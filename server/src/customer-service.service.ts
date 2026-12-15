import { BadRequestException, ForbiddenException, Injectable, NotFoundException, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { EpointsService } from './epoints.service';
import { ExternalCustomer } from './entities/external-customer.entity';
import { ServiceRecord } from './entities/service-record.entity';
import { ServiceParticipant } from './entities/service-participant.entity';
import { ServiceFeedback } from './entities/service-feedback.entity';
import { ServiceEvaluation } from './entities/service-evaluation.entity';
import { PointLedger } from './entities/point-ledger.entity';
import { User } from './entities/user.entity';
import { Duty } from './entities/duty.entity';
import { Feed } from './entities/feed.entity';
import { PiiService } from './pii.service';
import { Mission } from './entities/mission.entity';
import { ServiceMissionLink } from './entities/service-mission-link.entity';
import { Attachment } from './entities/attachment.entity';
import { StorageService } from './storage.service';

const ACTIVE_RECORD_STATUSES = ['New', 'Accepted', 'In Progress', 'Returned', 'Reopened', 'Pending Evaluation'];
const ARCHIVED_RECORD_STATUSES = ['Completed', 'Evaluated', 'Cancelled'];
const SERVICE_LEDGER_SOURCE_TYPES = ['service_standalone', 'mission_service_adjustment'];

const TRANSITIONS: Record<string, string[]> = {
  New: ['Accepted', 'Returned', 'In Progress', 'Cancelled'],
  Accepted: ['Pending Evaluation', 'Cancelled'],
  'In Progress': ['Pending Evaluation', 'Cancelled'],
  'Pending Evaluation': ['Reopened'],
  Reopened: ['Pending Evaluation', 'Cancelled'],
};

export function calculateServiceScore(scores: number[]) {
  if (scores.length >= 2) {
    return Math.round(scores[0] * 0.6 + scores[1] * 0.4);
  }
  return Math.round(scores[0] || 0);
}

export function calculateServicePoints(basePoints: number, totalScore: number) {
  const multiplier = totalScore >= 90 ? 1.1 : totalScore >= 70 ? 1.0 : 0.8;
  return Math.round(basePoints * multiplier);
}

export function calculateMissionAdjustment(basePoints: number, totalScore: number) {
  const multiplier = totalScore >= 90 ? 1.1 : totalScore >= 70 ? 1.0 : 0.8;
  return Math.round(basePoints * (multiplier - 1));
}

@Injectable()
export class CustomerServiceService implements OnApplicationBootstrap {
  constructor(
    @InjectRepository(ExternalCustomer) private readonly customerRepo: Repository<ExternalCustomer>,
    @InjectRepository(ServiceRecord) private readonly recordRepo: Repository<ServiceRecord>,
    @InjectRepository(ServiceParticipant) private readonly participantRepo: Repository<ServiceParticipant>,
    @InjectRepository(ServiceFeedback) private readonly feedbackRepo: Repository<ServiceFeedback>,
    @InjectRepository(ServiceEvaluation) private readonly evaluationRepo: Repository<ServiceEvaluation>,
    @InjectRepository(PointLedger) private readonly ledgerRepo: Repository<PointLedger>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(Duty) private readonly dutyRepo: Repository<Duty>,
    @InjectRepository(Mission) private readonly missionRepo: Repository<Mission>,
    @InjectRepository(ServiceMissionLink) private readonly missionLinkRepo: Repository<ServiceMissionLink>,
    @InjectRepository(Attachment) private readonly attachmentRepo: Repository<Attachment>,
    private readonly storageService: StorageService,
    private readonly piiService: PiiService,
    private readonly dataSource: DataSource,
    private readonly epointsService: EpointsService,
  ) {}

  async onApplicationBootstrap() {
    await this.ensurePerformanceIndexes();
    await this.syncUnappliedServicePoints();
  }

  async ensurePerformanceIndexes() {
    if (typeof this.dataSource?.query !== 'function') return;
    const indexSpecs: Array<{ table: string; name: string; columns: string }> = [
      { table: 'service_participants', name: 'idx_sp_record_user', columns: '(`service_record_id`, `user_id`)' },
      { table: 'service_participants', name: 'idx_sp_user', columns: '(`user_id`)' },
      { table: 'service_records', name: 'idx_sr_status_created', columns: '(`status`, `created_at`)' },
      { table: 'service_records', name: 'idx_sr_created_by', columns: '(`created_by`)' },
      { table: 'service_feedback', name: 'idx_sf_record_occurred', columns: '(`service_record_id`, `occurred_at`)' },
      { table: 'service_evaluations', name: 'idx_se_participant_eval', columns: '(`participant_id`, `evaluated_at`)' },
      { table: 'service_evaluations', name: 'idx_se_record', columns: '(`service_record_id`)' },
      { table: 'service_mission_links', name: 'idx_sml_record', columns: '(`service_record_id`)' },
      { table: 'attachments', name: 'idx_att_owner_created', columns: '(`owner_type`, `owner_id`, `created_at`)' },
      { table: 'point_ledgers', name: 'idx_pl_user_source_created', columns: '(`user_id`, `source_type`, `created_at`)' },
    ];
    try {
      const existing = await this.dataSource.query(
        `SELECT TABLE_NAME AS tableName, INDEX_NAME AS indexName
         FROM information_schema.statistics
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME IN ('service_participants', 'service_records', 'service_feedback', 'service_evaluations', 'service_mission_links', 'attachments', 'point_ledgers')`,
      );
      const existingSet = new Set(
        (existing || []).map((row: any) => `${row.tableName}:${row.indexName}`),
      );
      for (const spec of indexSpecs) {
        if (existingSet.has(`${spec.table}:${spec.name}`)) continue;
        try {
          await this.dataSource.query(`CREATE INDEX \`${spec.name}\` ON \`${spec.table}\` ${spec.columns}`);
        } catch (err) {
          // Ignore duplicate or missing table errors in heterogeneous environments
        }
      }
    } catch (error) {
      console.warn('ensurePerformanceIndexes warning:', error instanceof Error ? error.message : error);
    }
  }

  async syncUnappliedServicePoints() {
    try {
      const unsyncedEvals = await this.evaluationRepo.find({ where: { isSynced: false } });
      if (!unsyncedEvals.length) return;

      for (const evaluation of unsyncedEvals) {
        const ledgers = await this.ledgerRepo.find({ where: { sourceId: evaluation.id } });
        if (ledgers.length) {
          for (const ledger of ledgers) {
            const user = await this.userRepo.findOne({ where: { id: ledger.userId } });
            if (user) {
              user.points_balance = Math.max(0, user.points_balance + ledger.pointsDelta);
              if (ledger.pointsDelta > 0) {
                user.points_earned_lifetime += ledger.pointsDelta;
              }
              await this.userRepo.save(user);
            }
          }
        } else {
          const participant = await this.participantRepo.findOne({ where: { id: evaluation.participantId } });
          if (participant && evaluation.pointsAwarded > 0) {
            const user = await this.userRepo.findOne({ where: { id: participant.userId } });
            if (user) {
              user.points_balance = Math.max(0, user.points_balance + evaluation.pointsAwarded);
              user.points_earned_lifetime += evaluation.pointsAwarded;
              await this.userRepo.save(user);
            }
          }
        }
        evaluation.isSynced = true;
        await this.evaluationRepo.save(evaluation);
      }
    } catch (error) {
      console.warn('syncUnappliedServicePoints warning:', error instanceof Error ? error.message : error);
    }
  }

  private buildRecordVisibilityWhere(
    isPrivileged: boolean,
    requesterId: string,
    participatedRecordIds: string[],
    statuses: string[],
    allowCreatorPendingOnly = false,
  ) {
    if (isPrivileged) {
      return { status: In(statuses) };
    }
    const creatorCondition = allowCreatorPendingOnly
      ? { createdBy: requesterId, status: 'Pending Evaluation' }
      : { createdBy: requesterId, status: In(statuses) };
    if (!participatedRecordIds.length) {
      return creatorCondition;
    }
    return [
      { id: In(participatedRecordIds), status: In(statuses) },
      creatorCondition,
    ];
  }

  private async getServicePointsTotal(requesterId: string): Promise<number> {
    if (typeof this.ledgerRepo.createQueryBuilder === 'function') {
      const row = await this.ledgerRepo
        .createQueryBuilder('ledger')
        .select('COALESCE(SUM(ledger.pointsDelta), 0)', 'total')
        .where('ledger.userId = :userId', { userId: requesterId })
        .andWhere('ledger.sourceType IN (:...sourceTypes)', { sourceTypes: SERVICE_LEDGER_SOURCE_TYPES })
        .getRawOne();
      return Number(row?.total || 0);
    }
    const ledger = await this.ledgerRepo.find({
      select: { sourceType: true, pointsDelta: true },
      where: { userId: requesterId },
    });
    return ledger
      .filter((item) => SERVICE_LEDGER_SOURCE_TYPES.includes(item.sourceType))
      .reduce((sum, item) => sum + item.pointsDelta, 0);
  }

  private async loadRecordRelations(recordIds: string[]) {
    if (!recordIds.length) {
      return {
        participants: [] as ServiceParticipant[],
        feedback: [] as ServiceFeedback[],
        evaluations: [] as ServiceEvaluation[],
        links: [] as ServiceMissionLink[],
        attachmentMap: new Map<string, ReturnType<CustomerServiceService['serializeAttachment']>[]>(),
      };
    }
    const participants = (await this.participantRepo.find({ where: { serviceRecordId: In(recordIds) } })) || [];
    const participantIds = participants.map((item) => item.id);
    const [feedback, evaluations, links, attachments] = await Promise.all([
      this.feedbackRepo.find({ where: { serviceRecordId: In(recordIds) }, order: { occurredAt: 'DESC' } }),
      participantIds.length ? this.evaluationRepo.find({ where: { participantId: In(participantIds) }, order: { evaluatedAt: 'DESC' } }) : [],
      this.missionLinkRepo.find({ where: { serviceRecordId: In(recordIds) } }),
      this.attachmentRepo.find({ where: { ownerType: 'service', ownerId: In(recordIds) }, order: { createdAt: 'ASC' } }),
    ]);
    const attachmentMap = new Map<string, ReturnType<CustomerServiceService['serializeAttachment']>[]>();
    for (const attachment of attachments || []) {
      const list = attachmentMap.get(attachment.ownerId) || [];
      list.push(this.serializeAttachment(attachment));
      attachmentMap.set(attachment.ownerId, list);
    }
    return {
      participants,
      feedback: feedback || [],
      evaluations: evaluations || [],
      links: links || [],
      attachmentMap,
    };
  }

  private serializeCustomers(customers: ExternalCustomer[]) {
    return customers.map((item) => ({
      id: item.id,
      name: item.name,
      organization: item.organization,
      contactName: item.contactName,
      contactPhoneMasked: this.piiService.mask(this.piiService.decrypt(item.contactPhoneEncrypted)),
      servicePreferences: item.servicePreferences,
      enabled: item.enabled,
    }));
  }

  async getCenter(requesterId: string) {
    const [, requester] = await Promise.all([
      this.epointsService.autoUpdateActiveDuty(),
      this.requireUser(requesterId),
    ]);
    const isPrivileged = requester.roleType === 'Admin' || requester.roleType === 'Observer';

    const ownParticipants = (await this.participantRepo.find({
      select: { id: true, serviceRecordId: true, userId: true },
      where: { userId: requesterId },
    })) || [];
    const participatedRecordIds = [...new Set(ownParticipants.map((item) => item.serviceRecordId))];
    const ownParticipantIds = ownParticipants.map((item) => item.id);

    const activeWhere = this.buildRecordVisibilityWhere(isPrivileged, requesterId, participatedRecordIds, ACTIVE_RECORD_STATUSES, true);
    const archivedWhere = this.buildRecordVisibilityWhere(isPrivileged, requesterId, participatedRecordIds, ARCHIVED_RECORD_STATUSES, false);

    const [rawRecords, archivedCount, users, servicePointsTotal, rawOwnEvaluations, activeDuty, missions] = await Promise.all([
      this.recordRepo.find({ where: activeWhere, order: { createdAt: 'DESC' } }),
      typeof this.recordRepo.count === 'function'
        ? this.recordRepo.count({ where: archivedWhere })
        : Promise.resolve(0),
      this.userRepo.find({ select: { id: true, name: true, role: true, availability: true, enabled: true } }),
      this.getServicePointsTotal(requesterId),
      ownParticipantIds.length
        ? this.evaluationRepo.find({ select: { participantId: true, totalScore: true }, where: { participantId: In(ownParticipantIds) } })
        : Promise.resolve([] as ServiceEvaluation[]),
      this.dutyRepo.findOne({ where: { is_active: true } }),
      this.missionRepo.find({ select: { id: true, title: true, base_points: true, status: true, assigned_to: true } }),
    ]);

    const records = rawRecords || [];
    const ownEvaluations = rawOwnEvaluations || [];
    const recordIds = records.map((item) => item.id);
    const customerIds = [...new Set(records.map((item) => item.customerId))];

    const fetchCustomers = async () => {
      if (!isPrivileged && !customerIds.length) return [] as ExternalCustomer[];
      const customerQuery = this.customerRepo.createQueryBuilder('customer').addSelect('customer.contactPhoneEncrypted');
      if (!isPrivileged && customerIds.length && typeof customerQuery.where === 'function') {
        customerQuery.where('customer.id IN (:...customerIds)', { customerIds });
      }
      return (await customerQuery.getMany()) || [];
    };

    const [customers, relations] = await Promise.all([
      fetchCustomers(),
      this.loadRecordRelations(recordIds),
    ]);

    const { participants, feedback, evaluations, links, attachmentMap } = relations;
    return {
      currentUserId: requesterId,
      customers: this.serializeCustomers(customers),
      records: records.map((record) => ({ ...record, attachments: attachmentMap.get(record.id) || [] })),
      archivedCount,
      archivedLoaded: false,
      participants,
      feedback,
      evaluations,
      missionLinks: links,
      missions: missions.map(({ id, title, base_points, status, assigned_to }) => ({ id, title, base_points, status, assigned_to })),
      users: users.map(({ id, name, role, availability, enabled }) => ({ id, name, role, availability, enabled })),
      mySummary: {
        participatedCount: ownParticipantIds.length,
        evaluatedCount: ownEvaluations.length,
        averageScore: ownEvaluations.length ? Math.round(ownEvaluations.reduce((sum, item) => sum + item.totalScore, 0) / ownEvaluations.length) : 0,
        excellentCount: ownEvaluations.filter((item) => item.totalScore >= 90).length,
        servicePoints: servicePointsTotal,
      },
      canManage: requester.roleType === 'Admin',
      activeDutyUserId: activeDuty?.user_id || null,
      policy: {
        standardWorkdayHours: 8,
        standardWorkweekDays: 5,
        restProtection: '非值班人员在休息和休假期间不承担即时响应义务，不得因此扣分。',
        servicePrinciples: ['专业', '热情', '主动', '公平', '个性化'],
      },
    };
  }

  async getArchivedRecords(requesterId: string, page = 1, pageSize = 20) {
    const safePage = Math.max(1, Number(page) || 1);
    const safePageSize = Math.min(50, Math.max(1, Number(pageSize) || 20));
    const requester = await this.requireUser(requesterId);
    const isPrivileged = requester.roleType === 'Admin' || requester.roleType === 'Observer';

    let participatedRecordIds: string[] = [];
    if (!isPrivileged) {
      const ownParticipants = await this.participantRepo.find({
        select: { serviceRecordId: true },
        where: { userId: requesterId },
      });
      participatedRecordIds = [...new Set(ownParticipants.map((item) => item.serviceRecordId))];
    }

    const archivedWhere = this.buildRecordVisibilityWhere(isPrivileged, requesterId, participatedRecordIds, ARCHIVED_RECORD_STATUSES, false);
    const [records, total] = await this.recordRepo.findAndCount({
      where: archivedWhere,
      order: { createdAt: 'DESC' },
      skip: (safePage - 1) * safePageSize,
      take: safePageSize,
    });

    const recordIds = records.map((item) => item.id);
    const customerIds = [...new Set(records.map((item) => item.customerId))];
    const [customers, relations] = await Promise.all([
      customerIds.length
        ? this.customerRepo.createQueryBuilder('customer').addSelect('customer.contactPhoneEncrypted').where('customer.id IN (:...customerIds)', { customerIds }).getMany()
        : Promise.resolve([] as ExternalCustomer[]),
      this.loadRecordRelations(recordIds),
    ]);

    const { participants, feedback, evaluations, links, attachmentMap } = relations;
    return {
      records: records.map((record) => ({ ...record, attachments: attachmentMap.get(record.id) || [] })),
      customers: this.serializeCustomers(customers),
      participants,
      feedback,
      evaluations,
      missionLinks: links,
      total,
      page: safePage,
      pageSize: safePageSize,
      hasMore: safePage * safePageSize < total,
    };
  }

  async createCustomer(requesterId: string, data: any) {
    await this.assertAdmin(requesterId);
    const name = String(data.name || '').trim();
    if (!name || name.length > 120) throw new BadRequestException('客户名称不能为空且不能超过 120 个字符');
    const phone = this.piiService.normalizePhone(String(data.contactPhone || ''));
    await this.customerRepo.save(this.customerRepo.create({
      id: `c-${randomUUID()}`,
      name,
      organization: String(data.organization || '').trim().slice(0, 160),
      contactName: String(data.contactName || '').trim().slice(0, 80),
      contactPhoneEncrypted: this.piiService.encrypt(phone),
      servicePreferences: String(data.servicePreferences || '').trim() || null,
      enabled: true,
    }));
    return this.getCenter(requesterId);
  }

  private async validateRecordDraft(data: any) {
    await this.epointsService.autoUpdateActiveDuty();
    const customer = await this.customerRepo.findOne({ where: { id: String(data.customerId), enabled: true } });
    if (!customer) throw new BadRequestException('请选择有效客户');

    const title = String(data.title || '').trim();
    const description = String(data.description || '').trim();
    const promisedResult = String(data.promisedResult || '').trim();
    if (!title || !description || !promisedResult) throw new BadRequestException('标题、客户需求和承诺结果不能为空');

    const rawParticipants = this.parseArrayField(data.participants);
    if (!rawParticipants.length) throw new BadRequestException('请至少指定一名内部服务人员');
    const userIds = [...new Set(rawParticipants.map((item: any) => String(item.userId || '')))];
    if (userIds.length !== rawParticipants.length) throw new BadRequestException('服务参与人员不能重复');
    const users = await this.userRepo.createQueryBuilder('user')
      .addSelect('user.phoneEncrypted')
      .where('user.id IN (:...userIds)', { userIds })
      .andWhere('user.enabled = :enabled', { enabled: true })
      .getMany();
    if (users.length !== userIds.length) throw new BadRequestException('包含无效或停用的服务人员');
    if (users.some((item) => item.availability === 'Leave')) throw new BadRequestException('休假人员不能被分派服务');
    if (users.some((item) => item.roleType === 'Observer')) throw new BadRequestException('无法将客户服务分配给观察者');

    const weights = rawParticipants.map((item: any) => Number(item.contributionWeight));
    if (weights.some((item: number) => !Number.isInteger(item) || item < 1 || item > 100) || weights.reduce((sum: number, item: number) => sum + item, 0) !== 100) {
      throw new BadRequestException('参与人员贡献权重必须为整数且合计 100%');
    }

    const serviceMode = data.serviceMode === 'On Call' ? 'On Call' : 'Work Hours';
    const settlementMode = data.settlementMode === 'Mission Linked' ? 'Mission Linked' : 'Standalone';
    const rawLinks = this.parseArrayField(data.missionLinks);
    if (settlementMode === 'Mission Linked' && !rawLinks.length) throw new BadRequestException('任务关联服务至少需要关联一个内部任务');
    if (settlementMode === 'Standalone' && rawLinks.length) throw new BadRequestException('独立服务不能关联内部任务');
    if (rawLinks.length) {
      const missionIds = rawLinks.map((item: any) => String(item.missionId || '')).filter(Boolean);
      if (missionIds.length !== rawLinks.length || new Set(missionIds).size !== rawLinks.length) throw new BadRequestException('关联内部任务不能重复或为空');
      const missions = await this.missionRepo.find({ where: { id: In(missionIds) } });
      if (missions.length !== missionIds.length) throw new BadRequestException('包含不存在的内部任务');
      const linkWeights = rawLinks.map((item: any) => Number(item.allocationWeight));
      if (linkWeights.some((item: number) => !Number.isInteger(item) || item < 1 || item > 100) || linkWeights.reduce((sum: number, item: number) => sum + item, 0) !== 100) throw new BadRequestException('任务关联权重必须为整数且合计 100%');
    }

    if (serviceMode === 'On Call') {
      const coordinatorIds = rawParticipants.filter((item: any) => item.participantRole === 'On-Call Coordinator').map((item: any) => String(item.userId));
      const activeDuty = await this.dutyRepo.findOne({ where: { is_active: true } });
      if (!activeDuty || !coordinatorIds.includes(activeDuty.user_id)) throw new BadRequestException('非工作时间服务必须由当前值班人员担任协调人');
    }

    return {
      customer,
      title: title.slice(0, 255),
      serviceType: String(data.serviceType || '咨询支持').trim().slice(0, 80),
      description,
      promisedResult,
      priority: ['P0', 'P1', 'P2', 'P3', 'Normal'].includes(data.priority) ? data.priority : 'Normal',
      serviceMode,
      settlementMode,
      basePoints: Math.min(1000, Math.max(0, Number(data.basePoints) || 100)),
      startedAt: this.parseOptionalDate(data.startedAt, '服务开始时间'),
      promisedAt: this.parseOptionalDate(data.promisedAt, '服务结束时间'),
      rawParticipants,
      users,
      rawLinks,
    };
  }

  async createRecord(requesterId: string, data: any, requestOrigin = '', files: Express.Multer.File[] = []) {
    const creator = await this.requireUser(requesterId);
    const draft = await this.validateRecordDraft(data);
    const recordId = `sr-${randomUUID()}`;
    const attachments = await this.storageService.uploadFiles('service', recordId, requesterId, files);
    let savedRecord: ServiceRecord | null = null;
    try {
      await this.dataSource.transaction(async (manager) => {
        savedRecord = await manager.save(ServiceRecord, manager.create(ServiceRecord, {
          id: recordId,
          customerId: draft.customer.id,
          title: draft.title,
          serviceType: draft.serviceType,
          description: draft.description,
          promisedResult: draft.promisedResult,
          priority: draft.priority,
          serviceMode: draft.serviceMode,
          settlementMode: draft.settlementMode,
          basePoints: draft.basePoints,
          startedAt: draft.startedAt,
          promisedAt: draft.promisedAt,
          createdBy: creator.id,
        }));
        if (attachments.length) await manager.save(Attachment, attachments);
        const savedParticipants = await manager.save(ServiceParticipant, draft.rawParticipants.map((item: any) => manager.create(ServiceParticipant, {
          id: `sp-${randomUUID()}`,
          serviceRecordId: recordId,
          userId: String(item.userId),
          participantRole: ['Service Owner', 'Primary Provider', 'Collaborator', 'On-Call Coordinator'].includes(item.participantRole) ? item.participantRole : 'Collaborator',
          responsibility: String(item.responsibility || '').trim() || '按服务负责人安排完成服务工作',
          contributionWeight: Number(item.contributionWeight),
          workSummary: null,
        })));
        if (draft.rawLinks.length) {
          await manager.save(ServiceMissionLink, draft.rawLinks.map((item: any) => manager.create(ServiceMissionLink, {
            id: `sml-${randomUUID()}`,
            serviceRecordId: recordId,
            missionId: String(item.missionId),
            participantUserId: String(item.userId || savedParticipants[0].userId),
            allocationWeight: Number(item.allocationWeight),
          })));
        }
        const participantNames = draft.rawParticipants.map((p: any) => {
          const u = draft.users.find((item) => item.id === String(p.userId));
          return u ? u.name : '服务人员';
        });
        const descSnippet = draft.description.length > 80 ? `${draft.description.slice(0, 80)}...` : draft.description;
        await manager.save(Feed, manager.create(Feed, {
          id: `f-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          type: 'service',
          message: `【客户服务】${creator.name} 登记了客户“${draft.customer.name}”的服务事项“${draft.title}”（服务内容：${descSnippet}），服务人员：${participantNames.join('、')}。`,
          timestamp: new Date(),
        }));
      });
    } catch (error) {
      await this.storageService.deleteObjects(attachments.map((item) => item.objectKey));
      throw error;
    }

    const participantDetails = draft.rawParticipants.map((item: any) => {
      const user = draft.users.find((u) => u.id === String(item.userId))!;
      const phone = user.phoneEncrypted ? this.piiService.decrypt(user.phoneEncrypted) : undefined;
      return {
        user,
        role: item.participantRole,
        weight: Number(item.contributionWeight),
        phone,
      };
    });

    if (savedRecord) {
      try {
        await this.epointsService.sendServiceWecomNotification(
          savedRecord,
          draft.customer,
          creator.name,
          participantDetails,
          requestOrigin,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : '未知错误';
        console.error('WeCom service notification failed:', error);
        await this.epointsService.pushFeed('system', `【企业微信通知失败】服务“${draft.title}”已登记，但消息推送失败：${message}`);
      }
    }

    return this.getCenter(requesterId);
  }

  async updateReturnedRecord(requesterId: string, recordId: string, data: any, requestOrigin = '') {
    await this.assertAdmin(requesterId);
    const record = await this.requireRecord(recordId);
    if (record.status !== 'Returned') throw new BadRequestException('只有已退回的服务记录可以修改后重新分配');
    const admin = await this.requireUser(requesterId);
    const draft = await this.validateRecordDraft(data);
    let savedRecord: ServiceRecord | null = null;

    await this.dataSource.transaction(async (manager) => {
      record.customerId = draft.customer.id;
      record.title = draft.title;
      record.serviceType = draft.serviceType;
      record.description = draft.description;
      record.promisedResult = draft.promisedResult;
      record.priority = draft.priority;
      record.serviceMode = draft.serviceMode;
      record.settlementMode = draft.settlementMode;
      record.basePoints = draft.basePoints;
      record.startedAt = draft.startedAt;
      record.promisedAt = draft.promisedAt;
      record.completedAt = null;
      record.customerConfirmedAt = null;
      record.resultSummary = null;
      record.returnReason = null;
      record.returnedAt = null;
      record.customerSatisfaction = null;
      record.status = 'New';

      savedRecord = await manager.save(ServiceRecord, record);
      await manager.delete(ServiceMissionLink, { serviceRecordId: record.id });
      await manager.delete(ServiceParticipant, { serviceRecordId: record.id });

      const savedParticipants = await manager.save(ServiceParticipant, draft.rawParticipants.map((item: any) => manager.create(ServiceParticipant, {
        id: `sp-${randomUUID()}`,
        serviceRecordId: record.id,
        userId: String(item.userId),
        participantRole: ['Service Owner', 'Primary Provider', 'Collaborator', 'On-Call Coordinator'].includes(item.participantRole) ? item.participantRole : 'Collaborator',
        responsibility: String(item.responsibility || '').trim() || '按服务负责人安排完成服务工作',
        contributionWeight: Number(item.contributionWeight),
        workSummary: null,
      })));

      if (draft.rawLinks.length) {
        await manager.save(ServiceMissionLink, draft.rawLinks.map((item: any) => manager.create(ServiceMissionLink, {
          id: `sml-${randomUUID()}`,
          serviceRecordId: record.id,
          missionId: String(item.missionId),
          participantUserId: String(item.userId || savedParticipants[0].userId),
          allocationWeight: Number(item.allocationWeight),
        })));
      }

      const participantNames = draft.rawParticipants.map((p: any) => {
        const u = draft.users.find((item) => item.id === String(p.userId));
        return u ? u.name : '服务人员';
      });
      await manager.save(Feed, manager.create(Feed, {
        id: `f-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        type: 'service',
        message: `【客户服务重派】管理员 ${admin.name} 修改并重新分配了服务“${draft.title}”，服务人员：${participantNames.join('、')}。`,
        timestamp: new Date(),
      }));
    });

    const participantDetails = draft.rawParticipants.map((item: any) => {
      const user = draft.users.find((u) => u.id === String(item.userId))!;
      const phone = user.phoneEncrypted ? this.piiService.decrypt(user.phoneEncrypted) : undefined;
      return {
        user,
        role: item.participantRole,
        weight: Number(item.contributionWeight),
        phone,
      };
    });

    if (savedRecord) {
      try {
        await this.epointsService.sendServiceWecomNotification(
          savedRecord,
          draft.customer,
          admin.name,
          participantDetails,
          requestOrigin,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : '未知错误';
        console.error('WeCom service reassignment notification failed:', error);
        await this.epointsService.pushFeed('system', `【企业微信通知失败】服务“${draft.title}”已重新分配，但消息推送失败：${message}`);
      }
    }

    return this.getCenter(requesterId);
  }

  async updateRecordPoints(requesterId: string, recordId: string, data: any) {
    const requester = await this.requireUser(requesterId);
    const record = await this.requireRecord(recordId);

    if (requester.roleType !== 'Admin' && record.createdBy !== requesterId) {
      throw new ForbiddenException('仅管理员或登记人可以修改服务积分');
    }

    if (record.status === 'Cancelled') {
      throw new BadRequestException('已取消的服务记录不可修改积分');
    }

    const rawPoints = Number(data.basePoints);
    if (isNaN(rawPoints) || !Number.isInteger(rawPoints) || rawPoints < 0 || rawPoints > 1000) {
      throw new BadRequestException('基础积分必须为 0 至 1000 的整数');
    }

    const evaluations = await this.evaluationRepo.find({ where: { serviceRecordId: record.id } });
    if (evaluations.length > 0 && requester.roleType !== 'Admin') {
      throw new ForbiddenException('已完成结算的服务记录仅管理员可调整积分');
    }

    const newBasePoints = rawPoints;
    const oldBasePoints = record.basePoints;

    if (newBasePoints === oldBasePoints) {
      return this.getCenter(requesterId);
    }

    const recordParticipants = evaluations.length > 0 && record.settlementMode === 'Standalone'
      ? await this.participantRepo.find({ where: { serviceRecordId: record.id } })
      : [];
    const participantMap = new Map(recordParticipants.map((p) => [p.id, p]));

    await this.dataSource.transaction(async (manager) => {
      record.basePoints = newBasePoints;
      await manager.save(ServiceRecord, record);

      if (evaluations.length > 0 && record.settlementMode === 'Standalone') {
        for (const evaluation of evaluations) {
          const participant = participantMap.get(evaluation.participantId);
          if (!participant) continue;

          const oldPointsAwarded = evaluation.pointsAwarded;
          const newParticipantBasePoints = Math.round(newBasePoints * (participant.contributionWeight / 100));
          const newPointsAwarded = calculateServicePoints(newParticipantBasePoints, evaluation.totalScore);
          const delta = newPointsAwarded - oldPointsAwarded;

          if (delta !== 0) {
            evaluation.pointsAwarded = newPointsAwarded;
            await manager.save(ServiceEvaluation, evaluation);

            const user = await manager.findOne(User, { where: { id: participant.userId } });
            if (user) {
              user.points_balance = Math.max(0, user.points_balance + delta);
              if (delta > 0) {
                user.points_earned_lifetime += delta;
              } else {
                user.points_earned_lifetime = Math.max(0, user.points_earned_lifetime + delta);
              }
              await manager.save(User, user);
            }

            await manager.save(PointLedger, manager.create(PointLedger, {
              id: `pl-${randomUUID()}`,
              userId: participant.userId,
              sourceType: 'service_standalone',
              sourceId: `adj-${randomUUID()}`,
              targetType: 'user',
              targetId: participant.userId,
              pointsDelta: delta,
              reason: `客户服务“${record.title}”基础积分从 ${oldBasePoints} eP 修改为 ${newBasePoints} eP 重新核算`,
              operatorId: requesterId,
            }));
          }
        }
      }

      await manager.save(Feed, manager.create(Feed, {
        id: `f-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        type: 'service',
        message: `【服务积分调整】${requester.name} 将服务“${record.title}”的基础积分从 ${oldBasePoints} eP 修改为 ${newBasePoints} eP。`,
        timestamp: new Date(),
      }));
    });

    return this.getCenter(requesterId);
  }

  async transitionRecord(requesterId: string, recordId: string, data: any) {
    const requester = await this.requireUser(requesterId);
    if (requester.roleType === 'Observer') throw new ForbiddenException('观察者无权操作服务流转');
    const record = await this.requireRecord(recordId);
    const nextStatus = String(data.status || '');
    
    if (['Accepted', 'Returned', 'In Progress', 'Pending Evaluation'].includes(nextStatus)) {
      const isParticipant = await this.participantRepo.exists({ where: { serviceRecordId: record.id, userId: requesterId } });
      if (!isParticipant) throw new ForbiddenException('只允许指派的服务负责人操作此流转');
    } else if (nextStatus === 'Reopened') {
      await this.assertAdmin(requesterId);
    } else {
      await this.assertCanWorkOn(requesterId, record);
    }
    
    if (!(TRANSITIONS[record.status] || []).includes(nextStatus)) throw new BadRequestException(`不能从 ${record.status} 转为 ${nextStatus}`);
    if (nextStatus === 'Pending Evaluation' && !String(data.resultSummary || '').trim()) throw new BadRequestException('完成服务时必须填写结果摘要');
    if (nextStatus === 'Returned' && !String(data.returnReason || '').trim()) throw new BadRequestException('退回服务时必须填写原因');
    
    record.status = nextStatus;
    if (['Accepted', 'In Progress'].includes(nextStatus)) {
      if (!record.startedAt) record.startedAt = new Date();
      record.returnReason = null;
      record.returnedAt = null;
    }
    if (nextStatus === 'Returned') {
      record.returnReason = String(data.returnReason).trim();
      record.returnedAt = new Date();
      record.completedAt = null;
      record.customerConfirmedAt = null;
      record.resultSummary = null;
      record.customerSatisfaction = null;
    }
    if (nextStatus === 'Pending Evaluation') {
      record.completedAt = new Date();
      record.resultSummary = String(data.resultSummary).trim();
    }
    await this.recordRepo.save(record);
    return this.getCenter(requesterId);
  }

  async addFeedback(requesterId: string, recordId: string, data: any) {
    await this.assertAdmin(requesterId);
    const record = await this.requireRecord(recordId);
    const content = String(data.content || '').trim();
    if (!content) throw new BadRequestException('反馈内容不能为空');
    const level = ['Satisfied', 'Neutral', 'Dissatisfied'].includes(data.satisfactionLevel) ? data.satisfactionLevel : 'Neutral';
    
    await this.feedbackRepo.save(this.feedbackRepo.create({
      id: `sf-${randomUUID()}`,
      serviceRecordId: record.id,
      sourceType: String(data.sourceType || 'Customer Confirmation').slice(0, 40),
      satisfactionLevel: level,
      content,
      evidenceNote: String(data.evidenceNote || '').trim() || null,
      recordedBy: requesterId,
    }));
    
    record.customerSatisfaction = level;
    record.customerConfirmedAt = new Date();
    
    let outcomeScore = 80;
    let professionalismScore = 80;
    if (level === 'Satisfied') {
      outcomeScore = 95;
      professionalismScore = 95;
    } else if (level === 'Dissatisfied') {
      outcomeScore = 60;
      professionalismScore = 60;
    }
    const totalScore = calculateServiceScore([outcomeScore, professionalismScore]);
    
    const recordParticipants = await this.participantRepo.find({ where: { serviceRecordId: record.id } });
    const links = record.settlementMode === 'Mission Linked' ? await this.missionLinkRepo.find({ where: { serviceRecordId: record.id } }) : [];
    
    await this.dataSource.transaction(async (manager) => {
      for (const participant of recordParticipants) {
        const exists = await manager.exists(ServiceEvaluation, { where: { serviceRecordId: record.id, participantId: participant.id } });
        if (exists) continue;
        
        const participantBasePoints = Math.round(record.basePoints * (participant.contributionWeight / 100));
        const pointsAwarded = record.settlementMode === 'Standalone'
          ? calculateServicePoints(participantBasePoints, totalScore)
          : 0;
        
        const evaluationId = `se-${randomUUID()}`;
        
        const settlements = record.settlementMode === 'Standalone'
          ? [{ userId: participant.userId, targetType: 'user', targetId: participant.userId, sourceType: 'service_standalone', points: pointsAwarded, reason: `独立客户服务“${record.title}”自动评价 ${totalScore} 分` }]
          : await Promise.all(links.map(async (link) => {
            const mission = await manager.findOne(Mission, { where: { id: link.missionId } });
            if (!mission || !mission.assigned_to) throw new BadRequestException('关联任务必须存在责任人');
            const points = calculateMissionAdjustment(mission.base_points, totalScore);
            return { userId: mission.assigned_to, targetType: 'mission', targetId: mission.id, sourceType: 'mission_service_adjustment', points, reason: `客户服务“${record.title}”自动评价 ${totalScore} 分对任务“${mission.title}”的服务调整` };
          }));
        
        const totalPointsAwarded = settlements.reduce((sum, settlement) => sum + settlement.points, 0);

        const evaluation = manager.create(ServiceEvaluation, {
          id: evaluationId,
          serviceRecordId: record.id,
          participantId: participant.id,
          evaluatorId: requesterId,
          outcomeScore,
          professionalismScore,
          initiativeScore: professionalismScore,
          warmthScore: professionalismScore,
          fairnessScore: professionalismScore,
          collaborationScore: professionalismScore,
          totalScore,
          pointsAwarded: totalPointsAwarded,
          settlementType: record.settlementMode === 'Standalone' ? 'service_standalone' : 'mission_service_adjustment',
          evaluationComment: `系统根据客户反馈自动评价: ${content}`,
          improvementRequired: level === 'Dissatisfied' ? '需针对不满意反馈进行服务质量改进' : null,
          isSynced: true,
        });
        await manager.save(ServiceEvaluation, evaluation);
        
        for (const settlement of settlements) {
          await manager.save(PointLedger, manager.create(PointLedger, {
            id: `pl-${randomUUID()}`,
            userId: settlement.userId,
            sourceType: settlement.sourceType,
            sourceId: evaluationId,
            targetType: settlement.targetType,
            targetId: settlement.targetId,
            pointsDelta: settlement.points,
            reason: settlement.reason,
            operatorId: requesterId,
          }));
          
          const userToUpdate = await manager.findOne(User, { where: { id: settlement.userId } });
          if (userToUpdate) {
            userToUpdate.points_balance = Math.max(0, userToUpdate.points_balance + settlement.points);
            if (settlement.points > 0) {
              userToUpdate.points_earned_lifetime += settlement.points;
            }
            await manager.save(User, userToUpdate);
          }
        }
      }
      
      record.status = 'Evaluated';
      await manager.save(ServiceRecord, record);
      
      const participantNames = await Promise.all(recordParticipants.map(async p => {
        const u = await manager.findOne(User, { where: { id: p.userId } });
        return u ? u.name : '未知服务人员';
      }));
      await manager.save(Feed, manager.create(Feed, {
        id: `f-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        type: 'service',
        message: `【服务自动结算】系统根据客户反馈自动评价完成。服务“${record.title}”归档。参与人员: ${participantNames.join(', ')}，得分 ${totalScore} 分。`,
        timestamp: new Date(),
      }));
    });
    
    return this.getCenter(requesterId);
  }

  async evaluateParticipant(requesterId: string, recordId: string, participantId: string, data: any) {
    await this.assertAdmin(requesterId);
    const record = await this.requireRecord(recordId);
    if (!['Completed', 'Pending Evaluation'].includes(record.status)) throw new BadRequestException('服务完成后才能评价');
    if (!await this.feedbackRepo.exists({ where: { serviceRecordId: record.id } })) throw new BadRequestException('请先记录客户反馈证据');
    const participant = await this.participantRepo.findOne({ where: { id: participantId, serviceRecordId: record.id } });
    if (!participant) throw new NotFoundException('服务参与人不存在');
    if (await this.evaluationRepo.exists({ where: { serviceRecordId: record.id, participantId } })) throw new BadRequestException('该参与人已经评价并结算');
    const scores = ['outcomeScore', 'professionalismScore']
      .map((key) => this.requireScore(data[key]));
    const totalScore = calculateServiceScore(scores);
    const links = record.settlementMode === 'Mission Linked' ? await this.missionLinkRepo.find({ where: { serviceRecordId: record.id } }) : [];
    if (record.settlementMode === 'Mission Linked' && !links.length) throw new BadRequestException('任务关联服务缺少任务配置');
    const participantBasePoints = Math.round(record.basePoints * (participant.contributionWeight / 100));
    const pointsAwarded = record.settlementMode === 'Standalone'
      ? calculateServicePoints(participantBasePoints, totalScore)
      : 0;
    const comment = String(data.evaluationComment || '').trim();
    if (!comment) throw new BadRequestException('管理员必须填写评分依据');
    const evaluationId = `se-${randomUUID()}`;
    const participantUser = await this.requireUser(participant.userId);
    await this.dataSource.transaction(async (manager) => {
      const settlements = record.settlementMode === 'Standalone'
        ? [{ userId: participant.userId, targetType: 'user', targetId: participant.userId, sourceType: 'service_standalone', points: pointsAwarded, reason: `独立客户服务“${record.title}”管理员评价 ${totalScore} 分` }]
        : await Promise.all(links.map(async (link) => {
          const mission = await manager.findOne(Mission, { where: { id: link.missionId } });
          if (!mission || !mission.assigned_to) throw new BadRequestException('关联任务必须存在责任人');
          const points = calculateMissionAdjustment(mission.base_points, totalScore);
          return { userId: mission.assigned_to, targetType: 'mission', targetId: mission.id, sourceType: 'mission_service_adjustment', points, reason: `客户服务“${record.title}”评价 ${totalScore} 分对任务“${mission.title}”的服务调整` };
        }));
      const totalPointsAwarded = settlements.reduce((sum, settlement) => sum + settlement.points, 0);
      const evaluation = manager.create(ServiceEvaluation, {
        id: evaluationId,
        serviceRecordId: record.id,
        participantId,
        evaluatorId: requesterId,
        outcomeScore: scores[0],
        professionalismScore: scores[1],
        initiativeScore: scores[1],
        warmthScore: scores[1],
        fairnessScore: scores[1],
        collaborationScore: scores[1],
        totalScore,
        pointsAwarded: totalPointsAwarded,
        settlementType: record.settlementMode === 'Standalone' ? 'service_standalone' : 'mission_service_adjustment',
        evaluationComment: comment,
        improvementRequired: String(data.improvementRequired || '').trim() || null,
        isSynced: true,
      });
      await manager.save(ServiceEvaluation, evaluation);
      for (const settlement of settlements) {
        await manager.save(PointLedger, manager.create(PointLedger, {
          id: `pl-${randomUUID()}`,
          userId: settlement.userId,
          sourceType: settlement.sourceType,
          sourceId: evaluationId,
          targetType: settlement.targetType,
          targetId: settlement.targetId,
          pointsDelta: settlement.points,
          reason: settlement.reason,
          operatorId: requesterId,
        }));
        const targetUser = settlement.userId === participant.userId ? participantUser : await manager.findOneOrFail(User, { where: { id: settlement.userId } });
        targetUser.points_balance = Math.max(0, targetUser.points_balance + settlement.points);
        if (settlement.points > 0) targetUser.points_earned_lifetime += settlement.points;
        await manager.save(User, targetUser);
      }
      const evaluatedCount = await manager.count(ServiceEvaluation, { where: { serviceRecordId: record.id } });
      const participantCount = await manager.count(ServiceParticipant, { where: { serviceRecordId: record.id } });
      if (evaluatedCount >= participantCount) {
        record.status = 'Evaluated';
        await manager.save(ServiceRecord, record);
      }
      await manager.save(Feed, manager.create(Feed, {
        id: `f-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        type: 'service',
        message: `【服务评价】${participantUser.name} 在“${record.title}”中获得 ${totalScore} 分，结算 ${record.settlementMode === 'Standalone' ? `${pointsAwarded} eP` : '关联任务调整分'}。`,
        timestamp: new Date(),
      }));
    });
    return this.getCenter(requesterId);
  }

  private buildSummary(userId: string, participants: ServiceParticipant[], evaluations: ServiceEvaluation[], ledger: PointLedger[]) {
    const participantIds = new Set(participants.filter((item) => item.userId === userId).map((item) => item.id));
    const own = evaluations.filter((item) => participantIds.has(item.participantId));
    return {
      participatedCount: participantIds.size,
      evaluatedCount: own.length,
      averageScore: own.length ? Math.round(own.reduce((sum, item) => sum + item.totalScore, 0) / own.length) : 0,
      excellentCount: own.filter((item) => item.totalScore >= 90).length,
      servicePoints: ledger.filter((item) => ['service_standalone', 'mission_service_adjustment'].includes(item.sourceType)).reduce((sum, item) => sum + item.pointsDelta, 0),
    };
  }

  private requireScore(value: any) {
    const score = Number(value);
    if (!Number.isInteger(score) || score < 0 || score > 100) throw new BadRequestException('各评分项必须为 0 至 100 的整数');
    return score;
  }

  private parseArrayField(value: any) {
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      throw new BadRequestException('服务分配数据格式无效');
    }
  }

  private serializeAttachment(attachment: Attachment) {
    return {
      id: attachment.id,
      originalName: attachment.originalName,
      mimeType: attachment.mimeType,
      fileSize: attachment.fileSize,
      isImage: attachment.isImage,
      createdAt: attachment.createdAt,
      url: `/api/attachments/${attachment.id}/content`,
    };
  }

  private parseOptionalDate(value: any, label: string) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const date = new Date(raw);
    if (isNaN(date.getTime())) throw new BadRequestException(`${label}格式无效`);
    return date;
  }

  private async requireUser(userId: string) {
    const user = await this.userRepo.findOne({ where: { id: userId, enabled: true } });
    if (!user) throw new NotFoundException('内部人员不存在或已停用');
    return user;
  }

  private async requireRecord(recordId: string) {
    const record = await this.recordRepo.findOne({ where: { id: recordId } });
    if (!record) throw new NotFoundException('服务记录不存在');
    return record;
  }

  private async assertAdmin(userId: string) {
    if ((await this.requireUser(userId)).roleType !== 'Admin') throw new ForbiddenException('仅管理员可以执行此操作');
  }

  private async assertCanWorkOn(userId: string, record: ServiceRecord) {
    const user = await this.requireUser(userId);
    if (user.roleType === 'Admin' || record.createdBy === userId) return;
    if (!await this.participantRepo.exists({ where: { serviceRecordId: record.id, userId } })) throw new ForbiddenException('只能操作自己参与的服务');
  }
}
