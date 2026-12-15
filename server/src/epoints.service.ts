import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { User } from './entities/user.entity';
import { Mission } from './entities/mission.entity';
import { Reward } from './entities/reward.entity';
import { Transaction } from './entities/transaction.entity';
import { Ticket } from './entities/ticket.entity';
import { Duty } from './entities/duty.entity';
import { Feed } from './entities/feed.entity';
import { Setting } from './entities/setting.entity';
import { DatabaseSeedService } from './database-seed.service';
import { Credential } from './entities/credential.entity';
import { Attachment } from './entities/attachment.entity';
import { StorageService } from './storage.service';
import { DataSource } from 'typeorm';
import { Role } from './entities/role.entity';
import { TaskDomain } from './entities/task-domain.entity';
import { RoleTaskDomain } from './entities/role-task-domain.entity';
import { UserRole } from './entities/user-role.entity';
import { MissionDomain } from './entities/mission-domain.entity';
import { MissionNotificationRecipient } from './entities/mission-notification-recipient.entity';
import { PiiService } from './pii.service';
import { PointLedger } from './entities/point-ledger.entity';
import { ServiceRecord } from './entities/service-record.entity';
import { ExternalCustomer } from './entities/external-customer.entity';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';

@Injectable()
export class EpointsService {
  private currentUserId = 'u-2'; // System owner: Wang Fangchao
  private lastDutyCheckAt = 0;
  private dutyCheckPromise: Promise<void> | null = null;
  private readonly DUTY_CHECK_TTL_MS = 30_000;

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(Mission) private readonly missionRepo: Repository<Mission>,
    @InjectRepository(Reward) private readonly rewardRepo: Repository<Reward>,
    @InjectRepository(Transaction) private readonly transactionRepo: Repository<Transaction>,
    @InjectRepository(Ticket) private readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(Duty) private readonly dutyRepo: Repository<Duty>,
    @InjectRepository(Feed) private readonly feedRepo: Repository<Feed>,
    @InjectRepository(Setting) private readonly settingRepo: Repository<Setting>,
    @InjectRepository(Credential) private readonly credentialRepo: Repository<Credential>,
    @InjectRepository(Attachment) private readonly attachmentRepo: Repository<Attachment>,
    @InjectRepository(Role) private readonly roleRepo: Repository<Role>,
    @InjectRepository(TaskDomain) private readonly domainRepo: Repository<TaskDomain>,
    @InjectRepository(RoleTaskDomain) private readonly roleDomainRepo: Repository<RoleTaskDomain>,
    @InjectRepository(UserRole) private readonly userRoleRepo: Repository<UserRole>,
    @InjectRepository(MissionDomain) private readonly missionDomainRepo: Repository<MissionDomain>,
    @InjectRepository(MissionNotificationRecipient) private readonly missionRecipientRepo: Repository<MissionNotificationRecipient>,
    @InjectRepository(PointLedger) private readonly pointLedgerRepo: Repository<PointLedger>,
    private readonly storageService: StorageService,
    private readonly piiService: PiiService,
    private readonly dataSource: DataSource,
  ) {}

  async getAppState(requesterId = this.currentUserId) {
    await this.autoUpdateActiveDuty();
    const users = await this.userRepo.find();
    const requester = users.find((u) => u.id === requesterId);
    const isObserverOrAdmin = requester?.roleType === 'Admin' || requester?.roleType === 'Observer';
    const allMissions = await this.missionRepo.find();
    const missions = isObserverOrAdmin ? allMissions : allMissions.filter((m) => m.publishTarget !== 'self');
    const rewards = await this.rewardRepo.find();
    const transactions = await this.transactionRepo.find({ order: { created_at: 'DESC' } });
    const duty = await this.dutyRepo.find();
    const tickets = await this.ticketRepo.find();
    const feed = await this.feedRepo.find({ order: { timestamp: 'DESC' } });
    const attachments = await this.attachmentRepo.find({ order: { createdAt: 'ASC' } });
    const roles = await this.roleRepo.find({ where: { enabled: true } });
    const taskDomains = await this.domainRepo.find({ where: { enabled: true } });
    const roleDomainMappings = await this.roleDomainRepo.find();
    const userRoles = await this.userRoleRepo.find();
    const missionDomains = await this.missionDomainRepo.find();
    const roleById = new Map(roles.map((role) => [role.id, role]));
    const domainById = new Map(taskDomains.map((domain) => [domain.id, domain]));
    const attachmentMap = new Map<string, ReturnType<EpointsService['serializeAttachment']>[]>();
    for (const attachment of attachments) {
      const key = `${attachment.ownerType}:${attachment.ownerId}`;
      const list = attachmentMap.get(key) || [];
      list.push(this.serializeAttachment(attachment));
      attachmentMap.set(key, list);
    }
    
    const webhookSetting = await this.settingRepo.findOne({ where: { key: 'webhook_url' } });
    const mentionSetting = await this.settingRepo.findOne({ where: { key: 'webhook_mention_mobiles' } });
    const webhookUrl = webhookSetting?.value || '';

    return {
      users: users.map((user) => ({
        ...user,
        roles: userRoles.filter((item) => item.userId === user.id).map((item) => ({ ...item, role: roleById.get(item.roleId) })).filter((item) => item.role),
      })),
      missions: missions.map((mission) => ({
        ...mission,
        attachments: attachmentMap.get(`mission:${mission.id}`) || [],
        domains: missionDomains.filter((item) => item.missionId === mission.id).map((item) => ({ ...item, domain: domainById.get(item.domainId) })).filter((item) => item.domain),
      })),
      rewards,
      transactions,
      duty,
      tickets: tickets.map((ticket) => ({ ...ticket, attachments: attachmentMap.get(`ticket:${ticket.id}`) || [] })),
      feed,
      currentUserId: requesterId,
      roles,
      taskDomains,
      roleDomainMappings,
      wecomWebhook: {
        configured: this.isValidWecomWebhook(webhookUrl),
        maskedUrl: this.maskWebhookUrl(webhookUrl),
        mentionMobiles: mentionSetting?.value ? mentionSetting.value.split(',').filter(Boolean) : [],
      },
    };
  }

  async setCurrentUser(userId: string) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    this.currentUserId = userId;
    return this.getAppState(userId);
  }

  async pushFeed(type: string, message: string) {
    const feed = new Feed();
    feed.id = `f-${Date.now()}`;
    feed.type = type;
    feed.message = message;
    feed.timestamp = new Date();
    await this.feedRepo.save(feed);
  }

  async claimMission(missionId: string, userId: string) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (user.roleType === 'Observer') throw new ForbiddenException('观察者无法认领任务');

    const mission = await this.missionRepo.findOne({ where: { id: missionId } });
    if (!mission) throw new NotFoundException('Mission not found');
    if (mission.publishTarget === 'self') throw new ForbiddenException('该任务为管理员内部任务，无法认领');
    if (mission.status !== 'Available') throw new BadRequestException('Mission is not available');

    mission.status = 'In Progress';
    mission.assigned_to = userId;
    await this.missionRepo.save(mission);

    await this.pushFeed('mission', `${user.name} 认领了开发任务：${mission.title}。`);
    return this.getAppState(userId);
  }

  async submitProof(missionId: string, proofText: string, requesterId?: string) {
    const mission = await this.missionRepo.findOne({ where: { id: missionId } });
    if (!mission) throw new NotFoundException('Mission not found');
    if (mission.status !== 'In Progress') throw new BadRequestException('Mission is not in progress');
    if (requesterId && mission.assigned_to !== requesterId) {
      throw new ForbiddenException('只有当前任务承接人可以提交成果');
    }
    if (!String(proofText || '').trim()) throw new BadRequestException('请填写交付成果证明');

    const user = await this.userRepo.findOne({ where: { id: mission.assigned_to } });
    const userName = user ? user.name : '未知人员';

    mission.status = 'Pending Verification';
    mission.proof_of_work = proofText;
    await this.missionRepo.save(mission);

    await this.pushFeed('mission', `${userName} 提交了开发任务【${mission.title}】的交付成果，待主管核实。`);
    return this.getAppState();
  }

  async transferMission(requesterId: string, missionId: string, targetUserId: string) {
    const { requester, mission } = await this.getMemberMissionOwnership(requesterId, missionId);
    if (!targetUserId || targetUserId === requesterId) {
      throw new BadRequestException('请选择其他普通用户作为新的承接人');
    }

    const targetUser = await this.userRepo.findOne({ where: { id: targetUserId } });
    if (!targetUser) throw new NotFoundException('接手人员不存在');
    if (targetUser.roleType !== 'Member') throw new ForbiddenException('任务只能转给普通用户');
    if (targetUser.enabled === false) throw new BadRequestException('接手人员已停用');
    if (targetUser.availability === 'Leave') throw new BadRequestException('休假中的人员不能接手任务');

    mission.assigned_to = targetUser.id;
    mission.publishTarget = 'platform';
    mission.status = 'In Progress';
    mission.proof_of_work = '';
    await this.missionRepo.save(mission);

    await this.pushFeed('mission', `【任务转交】${requester.name} 将任务【${mission.title}】转交给 ${targetUser.name}，完成后由接手人获得全部任务积分。`);
    return this.getAppState(requesterId);
  }

  async returnMissionToAdmin(requesterId: string, missionId: string) {
    const { requester, mission } = await this.getMemberMissionOwnership(requesterId, missionId);
    const administrator = await this.findTaskAdministrator();

    mission.assigned_to = administrator.id;
    mission.publishTarget = 'self';
    mission.status = 'In Progress';
    mission.proof_of_work = '';
    await this.missionRepo.save(mission);

    await this.pushFeed('mission', `【任务退回】${requester.name} 将任务【${mission.title}】退回管理员 ${administrator.name}，任务转为管理自承接。`);
    return this.getAppState(requesterId);
  }

  private async getMemberMissionOwnership(requesterId: string, missionId: string) {
    const requester = await this.userRepo.findOne({ where: { id: requesterId } });
    if (!requester) throw new NotFoundException('User not found');
    if (requester.roleType !== 'Member') throw new ForbiddenException('仅普通用户可以转交或退回任务');

    const mission = await this.missionRepo.findOne({ where: { id: missionId } });
    if (!mission) throw new NotFoundException('Mission not found');
    if (mission.status !== 'In Progress') {
      throw new BadRequestException('只有进行中的任务可以转交或退回');
    }
    if (mission.assigned_to !== requesterId) {
      throw new ForbiddenException('只有当前任务承接人可以转交或退回');
    }

    return { requester, mission };
  }

  private async findTaskAdministrator() {
    const administrators = await this.userRepo.find({
      where: { roleType: 'Admin', enabled: true },
    });
    const administrator = administrators.find((user) => user.id === 'u-2') || administrators[0];
    if (!administrator) throw new BadRequestException('系统未配置可承接任务的管理员');
    return administrator;
  }

  async penalizeUser(userId: string, points: number, reason: string) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) return;

    user.points_balance = Math.max(0, user.points_balance - points);
    user.penalties_count += 1;
    user.points_deducted_total += points;
    await this.userRepo.save(user);

    await this.pushFeed('support', `🚨【效能问责】针对【${user.name}】进行违规扣分处罚：${reason}，扣减 ${points} eP。`);
  }

  async verifyMission(requesterId: string, missionId: string, isApproved: boolean, penalize = false) {
    await this.assertAdmin(requesterId);
    const mission = await this.missionRepo.findOne({ where: { id: missionId } });
    if (!mission) throw new NotFoundException('Mission not found');
    if (mission.status !== 'Pending Verification') throw new BadRequestException('Mission is not pending verification');

    const earner = await this.userRepo.findOne({ where: { id: mission.assigned_to } });
    if (!earner) throw new NotFoundException('Assignee not found');

    const verifier = await this.userRepo.findOne({ where: { id: requesterId } });
    const verifierName = verifier ? verifier.name : '主管';

    if (isApproved) {
      const awardPoints = Math.round(mission.base_points * mission.multiplier);
      earner.points_balance += awardPoints;
      earner.points_earned_lifetime += awardPoints;
      await this.userRepo.save(earner);
      await this.pointLedgerRepo.save(this.pointLedgerRepo.create({
        id: `pl-${randomUUID()}`,
        userId: earner.id,
        sourceType: 'mission_base',
        sourceId: mission.id,
        targetType: 'user',
        targetId: earner.id,
        pointsDelta: awardPoints,
        reason: `内部任务“${mission.title}”基础奖励`,
        operatorId: requesterId,
      }));

      mission.status = 'Completed';
      await this.missionRepo.save(mission);

      await this.pushFeed('mission', `✅【成果批复】主管 ${verifierName} 审核通过了 ${earner.name} 提交的【${mission.title}】。发放积分 ${awardPoints} eP！`);
    } else {
      mission.status = 'Available';
      mission.proof_of_work = '';
      await this.missionRepo.save(mission);

      await this.pushFeed('mission', `❌【成果驳回】主管 ${verifierName} 驳回了 ${earner.name} 提交的【${mission.title}】交付成果，任务退回看板。`);

      if (penalize) {
        await this.penalizeUser(earner.id, 50, `虚报【${mission.title}】的交付成果/进度灌水`);
      }
    }

    return this.getAppState(requesterId);
  }

  async updateMultiplier(requesterId: string, missionId: string, newMultiplier: number) {
    await this.assertAdmin(requesterId);
    const mission = await this.missionRepo.findOne({ where: { id: missionId } });
    if (!mission) throw new NotFoundException('Mission not found');

    mission.multiplier = newMultiplier;
    await this.missionRepo.save(mission);

    const user = await this.userRepo.findOne({ where: { id: requesterId } });
    const userName = user ? user.name : '主管';

    await this.pushFeed('system', `【战略倍率】主管 ${userName} 将任务【${mission.title}】战略奖励倍率调整为 ${newMultiplier.toFixed(1)}x。`);
    return this.getAppState(requesterId);
  }

  async getPersonnel(requesterId: string) {
    await this.assertAdmin(requesterId);
    const users = await this.userRepo.createQueryBuilder('user').addSelect('user.phoneEncrypted').getMany();
    const roles = await this.roleRepo.find({ where: { enabled: true } });
    const assignments = await this.userRoleRepo.find();
    const credentials = await this.credentialRepo.find();
    return users.map((user) => {
      const phone = this.piiService.decrypt(user.phoneEncrypted);
      return {
        id: user.id,
        name: user.name,
        avatar: user.avatar,
        permissionType: user.roleType,
        username: credentials.find((item) => item.userId === user.id)?.username || '',
        phone,
        phoneMasked: this.piiService.mask(phone),
        enabled: user.enabled,
        availability: user.availability,
        roles: assignments.filter((item) => item.userId === user.id).map((item) => ({ ...item, role: roles.find((role) => role.id === item.roleId) })).filter((item) => item.role),
      };
    });
  }

  async createPersonnel(requesterId: string, data: any) {
    await this.assertAdmin(requesterId);
    const name = String(data.name || '').trim();
    const username = String(data.username || '').trim();
    const password = String(data.password || '');
    if (!name || name.length > 32) throw new BadRequestException('姓名不能为空且不能超过 32 个字符');
    if (!/^[a-zA-Z][a-zA-Z0-9._-]{2,31}$/.test(username)) throw new BadRequestException('登录账号需以字母开头，长度 3-32 位');
    if (password.length < 6) throw new BadRequestException('初始密码不能少于 6 位');
    if (await this.credentialRepo.findOne({ where: { username } })) throw new BadRequestException('登录账号已存在');
    const phone = this.piiService.normalizePhone(data.phone || '');
    const phoneHash = this.piiService.hash(phone);
    if (phoneHash) {
      const duplicate = await this.userRepo.createQueryBuilder('user').addSelect('user.phoneHash').where('user.phoneHash = :phoneHash', { phoneHash }).getOne();
      if (duplicate) throw new BadRequestException('该手机号已绑定其他成员');
    }
    const roleAssignments = await this.validateRoleAssignments(data.roles);
    const primaryRole = await this.roleRepo.findOne({ where: { id: roleAssignments[0].roleId } });
    if (!primaryRole) throw new BadRequestException('角色不存在');
    const targetRoleType = data.roleType || data.permissionType;
    const roleType = targetRoleType === 'Observer' ? 'Observer' : 'Member';
    const userId = `u-${randomUUID()}`;
    const user = this.userRepo.create({
      id: userId, name, avatar: '/avatars/dev.png', role: primaryRole.name, roleType,
      points_balance: 0, points_earned_lifetime: 0, penalties_count: 0, points_deducted_total: 0,
      phoneEncrypted: this.piiService.encrypt(phone), phoneHash, enabled: data.enabled !== false,
      availability: ['Available', 'Busy', 'Leave'].includes(data.availability) ? data.availability : 'Available',
    });
    await this.dataSource.transaction(async (manager) => {
      await manager.save(User, user);
      await manager.save(Credential, { userId, username, passwordHash: await bcrypt.hash(password, 12) });
      await manager.save(UserRole, roleAssignments.map((item) => ({ id: `${userId}:${item.roleId}`, userId, ...item })));
    });
    await this.pushFeed('system', `【人员新增】管理员添加了成员 ${name}，角色为 ${primaryRole.name}。`);
    return this.getPersonnel(requesterId);
  }

  async deletePersonnel(requesterId: string, userId: string) {
    await this.assertAdmin(requesterId);
    if (userId === 'u-2') throw new ForbiddenException('王方超是系统初始管理员，不允许删除');
    const user = await this.userRepo.createQueryBuilder('user').addSelect('user.avatarObjectKey').where('user.id = :userId', { userId }).getOne();
    if (!user) throw new NotFoundException('成员不存在');
    await this.dataSource.transaction(async (manager) => {
      await manager.update(Mission, { assigned_to: userId }, { assigned_to: 'u-2' });
      await manager.update(Ticket, { reporter_id: userId }, { reporter_id: 'u-2' });
      await manager.update(Ticket, { assigned_to: userId }, { assigned_to: 'u-2' });
      await manager.update(Transaction, { user_id: userId }, { user_id: 'u-2' });
      await manager.delete(Duty, { user_id: userId });
      await manager.delete(UserRole, { userId });
      await manager.delete(Credential, { userId });
      await manager.delete(User, { id: userId });
    });
    if (user.avatarObjectKey) await this.storageService.deleteObjects([user.avatarObjectKey]);
    await this.pushFeed('system', `【人员移除】管理员移除了成员 ${user.name}，其历史业务记录已转交王方超。`);
    return this.getPersonnel(requesterId);
  }

  async updatePersonnelAvatar(requesterId: string, userId: string, file?: Express.Multer.File) {
    await this.assertAvatarPermission(requesterId, userId);
    if (!file) throw new BadRequestException('请选择头像图片');
    const user = await this.userRepo.createQueryBuilder('user')
      .addSelect('user.avatarObjectKey')
      .addSelect('user.avatarMimeType')
      .where('user.id = :userId', { userId })
      .getOne();
    if (!user) throw new NotFoundException('成员不存在');
    const uploaded = await this.storageService.uploadAvatar(userId, file);
    const previousObjectKey = user.avatarObjectKey;
    try {
      user.avatarObjectKey = uploaded.objectKey;
      user.avatarMimeType = uploaded.mimeType;
      user.avatar = this.buildAvatarUrl(userId, uploaded.objectKey);
      await this.userRepo.save(user);
    } catch (error) {
      await this.storageService.deleteObjects([uploaded.objectKey]);
      throw error;
    }
    if (previousObjectKey) await this.storageService.deleteObjects([previousObjectKey]);
    return { success: true, avatar: user.avatar };
  }

  async resetPersonnelAvatar(requesterId: string, userId: string) {
    await this.assertAvatarPermission(requesterId, userId);
    const user = await this.userRepo.createQueryBuilder('user')
      .addSelect('user.avatarObjectKey')
      .addSelect('user.avatarMimeType')
      .where('user.id = :userId', { userId })
      .getOne();
    if (!user) throw new NotFoundException('成员不存在');
    const previousObjectKey = user.avatarObjectKey;
    user.avatarObjectKey = null;
    user.avatarMimeType = null;
    user.avatar = this.defaultAvatar(userId);
    await this.userRepo.save(user);
    if (previousObjectKey) await this.storageService.deleteObjects([previousObjectKey]);
    return { success: true, avatar: user.avatar };
  }

  private async assertAvatarPermission(requesterId: string, userId: string) {
    if (requesterId === userId) return;
    await this.assertAdmin(requesterId);
  }

  async getPersonnelAvatar(userId: string) {
    const user = await this.userRepo.createQueryBuilder('user')
      .addSelect('user.avatarObjectKey')
      .addSelect('user.avatarMimeType')
      .where('user.id = :userId', { userId })
      .getOne();
    if (!user?.avatarObjectKey || !user.avatarMimeType) throw new NotFoundException('自定义头像不存在');
    return { mimeType: user.avatarMimeType, stream: await this.storageService.getObject(user.avatarObjectKey) };
  }

  private buildAvatarUrl(userId: string, objectKey: string) {
    const version = objectKey.split('/').pop() || randomUUID();
    return `/api/personnel/${encodeURIComponent(userId)}/avatar?v=${encodeURIComponent(version)}`;
  }

  private defaultAvatar(userId: string) {
    return userId === 'u-2' ? '/avatars/senior_dev.png' : '/avatars/dev.png';
  }

  async updatePersonnel(requesterId: string, userId: string, data: any) {
    await this.assertAdmin(requesterId);
    const user = await this.userRepo.createQueryBuilder('user').addSelect('user.phoneEncrypted').addSelect('user.phoneHash').where('user.id = :userId', { userId }).getOne();
    if (!user) throw new NotFoundException('成员不存在');
    const name = String(data.name || '').trim();
    if (!name || name.length > 32) throw new BadRequestException('姓名不能为空且不能超过 32 个字符');
    const phone = this.piiService.normalizePhone(data.phone || '');
    const roleAssignments = await this.validateRoleAssignments(data.roles);
    const phoneHash = this.piiService.hash(phone);
    if (phoneHash) {
      const duplicate = await this.userRepo.createQueryBuilder('user').addSelect('user.phoneHash').where('user.phoneHash = :phoneHash AND user.id != :userId', { phoneHash, userId }).getOne();
      if (duplicate) throw new BadRequestException('该手机号已绑定其他成员');
    }
    const primaryRole = await this.roleRepo.findOne({ where: { id: roleAssignments[0].roleId, enabled: true } });
    if (!primaryRole) throw new BadRequestException('角色不存在');
    user.name = name;
    user.phoneEncrypted = this.piiService.encrypt(phone);
    user.phoneHash = phoneHash;
    user.enabled = data.enabled !== false;
    user.availability = ['Available', 'Busy', 'Leave'].includes(data.availability) ? data.availability : 'Available';
    user.role = primaryRole.name;
    if (userId !== 'u-2') {
      const targetRoleType = data.roleType || data.permissionType;
      if (['Member', 'Observer'].includes(targetRoleType)) {
        user.roleType = targetRoleType;
      }
    }
    await this.dataSource.transaction(async (manager) => {
      await manager.save(User, user);
      await manager.delete(UserRole, { userId });
      await manager.save(UserRole, roleAssignments.map((item) => ({
        id: `${userId}:${item.roleId}`,
        userId,
        roleId: item.roleId,
        isPrimary: Boolean(item.isPrimary),
        level: item.level,
      })));
    });
    return this.getPersonnel(requesterId);
  }

  private async validateRoleAssignments(value: any) {
    const assignments = Array.isArray(value) ? value : [];
    if (assignments.length === 0) throw new BadRequestException('请至少选择一个角色');
    const results: { roleId: string; isPrimary: boolean; level: number }[] = [];
    for (let i = 0; i < assignments.length; i++) {
      const roleId = String(assignments[i].roleId || '');
      if (!await this.roleRepo.findOne({ where: { id: roleId, enabled: true } })) throw new BadRequestException('角色不存在或已停用');
      results.push({ roleId, isPrimary: i === 0, level: assignments[i].level ?? 1 });
    }
    return results;
  }

  async previewMissionRecipients(requesterId: string, data: any) {
    await this.assertAdmin(requesterId);
    const domainIds = this.parseMissionDomainIds(data);
    const matches = await this.matchMissionRecipients(domainIds);
    return {
      domains: await this.domainRepo.find({ where: { id: In(domainIds) } }),
      recipients: matches.map((item) => ({ userId: item.userId, name: item.name, phoneMasked: this.piiService.mask(item.phone), roleNames: item.roleNames, matchType: item.matchType, mentioned: item.mentioned })),
      mentionCount: matches.filter((item) => item.mentioned && item.phone).length,
    };
  }

  async createMission(missionData: any, files: Express.Multer.File[] = [], userId = this.currentUserId, requestOrigin = '') {
    await this.assertAdmin(userId);
    const domainIds = this.parseMissionDomainIds(missionData);
    const primaryDomainId = missionData.primaryDomainId;
    const domains = await this.domainRepo.find({ where: { id: In(domainIds), enabled: true } });
    if (domains.length !== domainIds.length) throw new BadRequestException('包含无效任务领域');
    const publishTarget = missionData.publish_target === 'self' ? 'self' : 'platform';
    const isSelf = publishTarget === 'self';
    const recipients = isSelf ? [] : await this.matchMissionRecipients(domainIds);
    const mission = new Mission();
    mission.id = `m-${Date.now()}`;
    mission.title = missionData.title;
    mission.description = missionData.description;
    mission.base_points = Number(missionData.base_points);
    mission.multiplier = Number(missionData.multiplier || 1.0);
    mission.category = domains.find((item) => item.id === primaryDomainId)?.code || 'software';
    mission.priority = ['Normal', 'High', 'Critical'].includes(missionData.priority) ? missionData.priority : 'Normal';
    mission.publishTarget = publishTarget;
    if (isSelf) {
      mission.status = 'In Progress';
      mission.assigned_to = userId;
    } else {
      mission.status = 'Available';
      mission.assigned_to = null as any;
    }
    const attachments = await this.storageService.uploadFiles('mission', mission.id, userId, files);
    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.save(Mission, mission);
        if (attachments.length) await manager.save(Attachment, attachments);
        await manager.save(MissionDomain, domainIds.map((domainId) => ({ id: `${mission.id}:${domainId}`, missionId: mission.id, domainId, isPrimary: domainId === primaryDomainId })));
        if (recipients.length) await manager.save(MissionNotificationRecipient, recipients.map((item) => ({ id: randomUUID(), missionId: mission.id, userId: item.userId, matchType: item.matchType, roleNames: item.roleNames.join('、'), mentioned: item.mentioned })));
      });
    } catch (error) {
      await this.storageService.deleteObjects(attachments.map((item) => item.objectKey));
      throw error;
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    const userName = user ? user.name : '主管';

    if (isSelf) {
      await this.pushFeed('mission', `【管理自承接】主管 ${userName} 发布并承接了内部任务：${missionData.title}。`);
    } else {
      await this.pushFeed('system', `【任务发布】主管 ${userName} 发布了新战术任务：${missionData.title}，基础分 ${missionData.base_points} eP。`);
      try {
        await this.sendMissionWecomNotification(mission, userName, attachments.length, domains.map((item) => item.name), recipients.filter((item) => item.mentioned).map((item) => item.phone).filter(Boolean), requestOrigin);
      } catch (error) {
        const message = error instanceof Error ? error.message : '未知错误';
        console.error('WeCom mission notification failed:', error);
        await this.pushFeed('system', `【企业微信通知失败】任务“${mission.title}”已发布，但消息推送失败：${message}`);
      }
    }
    return this.getAppState(userId);
  }

  async purchaseReward(rewardId: string, userId: string, customPoints?: number, remark?: string) {
    const reward = await this.rewardRepo.findOne({ where: { id: rewardId } });
    if (!reward) throw new NotFoundException('Reward not found');
    const isCashOut = reward.category === 'CashOut';
    const isReimbursement = reward.category === 'Reimbursement';

    if (reward.inventory <= 0) {
      const channelName = isCashOut ? '提现通道' : isReimbursement ? '报销通道' : '商品';
      throw new BadRequestException(`该${channelName}已售罄或维护中`);
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    let pointsSpent = reward.points_cost;

    if (isCashOut || isReimbursement || (customPoints !== undefined && customPoints !== null && (typeof customPoints !== 'string' || (customPoints as string).trim() !== ''))) {
      const parsedPoints = Number(customPoints ?? reward.points_cost);
      if (!Number.isFinite(parsedPoints) || !Number.isInteger(parsedPoints) || parsedPoints <= 0) {
        throw new BadRequestException(isCashOut ? '提现积分必须为大于 0 的整数' : isReimbursement ? '报销积分必须为大于 0 的整数' : '兑换积分必须为大于 0 的整数');
      }
      pointsSpent = parsedPoints;
    }

    if (user.points_balance < pointsSpent) {
      throw new BadRequestException(`可用积分不足（当前可用 ${user.points_balance} eP，需要 ${pointsSpent} eP）`);
    }

    // Deduct points and stock
    user.points_balance -= pointsSpent;
    await this.userRepo.save(user);

    reward.inventory -= 1;
    await this.rewardRepo.save(reward);

    // Clean and validate remark
    const cleanRemark = remark && typeof remark === 'string' ? remark.trim().slice(0, 255) : undefined;

    // Save transaction
    const tx = new Transaction();
    tx.id = `tx-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    tx.user_id = userId;
    tx.reward_id = rewardId;
    tx.points_spent = pointsSpent;
    tx.status = 'Pending Delivery';
    tx.remark = cleanRemark;
    tx.created_at = new Date();
    await this.transactionRepo.save(tx);

    if (isCashOut) {
      const cashYuan = (pointsSpent * 0.9).toFixed(2);
      await this.pushFeed('system', `💵【积分提现】${user.name} 申请积分提现：消耗 ${pointsSpent} eP，折现 ¥${cashYuan} 元现金打款。`);
    } else if (isReimbursement) {
      const reimbYuan = pointsSpent.toFixed(2);
      const categoryTag = cleanRemark ? ` [类目: ${cleanRemark}]` : '';
      await this.pushFeed('system', `🧾【行政报销】${user.name} 申请行政报销${categoryTag}：消耗 ${pointsSpent} eP，核销报销金额 ¥${reimbYuan} 元。`);
    } else {
      await this.pushFeed('system', `🛒【商城兑换】${user.name} 申请兑换福利礼品：${reward.title}，消耗 ${reward.points_cost} eP。`);
    }
    return this.getAppState(userId);
  }

  async createReward(requesterId: string, data: any, imageFile?: Express.Multer.File) {
    await this.assertAdmin(requesterId);
    const values = this.validateRewardData(data);
    const rewardId = `r-${randomUUID().replace(/-/g, '').slice(0, 30)}`;
    const attachment = imageFile ? await this.storageService.uploadRewardImage(rewardId, requesterId, imageFile) : null;
    const reward = this.rewardRepo.create({ id: rewardId, ...values, image: attachment ? `/api/rewards/${rewardId}/image` : values.image });
    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.save(Reward, reward);
        if (attachment) await manager.save(Attachment, attachment);
      });
    } catch (error) {
      if (attachment) await this.storageService.deleteObjects([attachment.objectKey]);
      throw error;
    }
    await this.pushFeed('system', `【商品新增】管理员上架了福利商品：${reward.title}。`);
    return this.getAppState(requesterId);
  }

  async updateReward(requesterId: string, rewardId: string, data: any, imageFile?: Express.Multer.File) {
    await this.assertAdmin(requesterId);
    const reward = await this.rewardRepo.findOne({ where: { id: rewardId } });
    if (!reward) throw new NotFoundException('商品不存在');
    const values = this.validateRewardData(data);
    const oldAttachment = await this.attachmentRepo.findOne({ where: { ownerType: 'reward', ownerId: rewardId } });
    const newAttachment = imageFile ? await this.storageService.uploadRewardImage(rewardId, requesterId, imageFile) : null;
    const keepsUploadedImage = !imageFile && values.image.includes(`/api/rewards/${rewardId}/image`);
    const currentImage = reward.image;
    Object.assign(reward, values, { image: newAttachment ? `/api/rewards/${rewardId}/image` : keepsUploadedImage ? currentImage : values.image });
    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.save(Reward, reward);
        if (oldAttachment && !keepsUploadedImage) await manager.delete(Attachment, { id: oldAttachment.id });
        if (newAttachment) await manager.save(Attachment, newAttachment);
      });
    } catch (error) {
      if (newAttachment) await this.storageService.deleteObjects([newAttachment.objectKey]);
      throw error;
    }
    if (oldAttachment && !keepsUploadedImage) await this.storageService.deleteObjects([oldAttachment.objectKey]);
    await this.pushFeed('system', `【商品更新】管理员更新了福利商品：${reward.title}。`);
    return this.getAppState(requesterId);
  }

  async deleteReward(requesterId: string, rewardId: string) {
    await this.assertAdmin(requesterId);
    const reward = await this.rewardRepo.findOne({ where: { id: rewardId } });
    if (!reward) throw new NotFoundException('商品不存在');
    const transactionCount = await this.transactionRepo.count({ where: { reward_id: rewardId } });
    if (transactionCount > 0) throw new BadRequestException('该商品已有兑换记录，不能删除；可将库存改为 0 进行下架');
    const attachment = await this.attachmentRepo.findOne({ where: { ownerType: 'reward', ownerId: rewardId } });
    await this.dataSource.transaction(async (manager) => {
      if (attachment) await manager.delete(Attachment, { id: attachment.id });
      await manager.remove(Reward, reward);
    });
    if (attachment) await this.storageService.deleteObjects([attachment.objectKey]);
    await this.pushFeed('system', `【商品删除】管理员删除了福利商品：${reward.title}。`);
    return this.getAppState(requesterId);
  }

  async getRewardImage(rewardId: string) {
    const attachment = await this.attachmentRepo.findOne({ where: { ownerType: 'reward', ownerId: rewardId, isImage: true } });
    if (!attachment) throw new NotFoundException('商品图片不存在');
    return { attachment, stream: await this.storageService.getObject(attachment.objectKey) };
  }

  async getTransactions(requesterId: string) {
    await this.assertAdmin(requesterId);
    return this.transactionRepo.find({ order: { created_at: 'DESC' } });
  }

  async deliverReward(requesterId: string, txId: string) {
    await this.assertAdmin(requesterId);
    const tx = await this.transactionRepo.findOne({ where: { id: txId } });
    if (!tx) throw new NotFoundException('Transaction not found');

    tx.status = 'Delivered';
    await this.transactionRepo.save(tx);

    const user = await this.userRepo.findOne({ where: { id: tx.user_id } });
    const reward = await this.rewardRepo.findOne({ where: { id: tx.reward_id } });
    const userName = user ? user.name : '未知人员';
    const rewardTitle = reward ? reward.title : '未知商品';

    if (reward && reward.category === 'CashOut') {
      const cashYuan = (tx.points_spent * 0.9).toFixed(2);
      await this.pushFeed('system', `【提现打款到账】已向 ${userName} 完成积分提现现金打款：消耗 ${tx.points_spent} eP，折现实发 ¥${cashYuan} 元。`);
    } else if (reward && reward.category === 'Reimbursement') {
      const reimbYuan = Number(tx.points_spent).toFixed(2);
      const categoryTag = tx.remark ? ` [类目: ${tx.remark}]` : '';
      await this.pushFeed('system', `【报销款发放】已向 ${userName} 完成行政报销款发放${categoryTag}：消耗 ${tx.points_spent} eP，报销实发 ¥${reimbYuan} 元。`);
    } else {
      await this.pushFeed('system', `【福利发放】已向 ${userName} 交付了兑换的福利：${rewardTitle}。`);
    }
    return this.getAppState(requesterId);
  }

  async raiseAlert(ticketData: any, files: Express.Multer.File[] = [], reporterId = ticketData.reporter_id) {
    const reporter = await this.userRepo.findOne({ where: { id: reporterId } });
    if (!reporter) throw new NotFoundException('Reporter not found');

    const activeDuty = await this.dutyRepo.findOne({ where: { is_active: true } });
    const assigneeId = activeDuty ? activeDuty.user_id : 'u-2';

    let pointsReward = 100;
    if (ticketData.severity === 'Critical') pointsReward = 300;
    else if (ticketData.severity === 'High') pointsReward = 200;
    else if (ticketData.severity === 'Medium') pointsReward = 100;

    const ticket = new Ticket();
    ticket.id = `t-${Date.now()}`;
    ticket.reporter_id = reporterId;
    ticket.title = ticketData.title;
    ticket.description = ticketData.description;
    ticket.severity = ticketData.severity;
    ticket.assigned_to = assigneeId;
    ticket.status = 'Open';
    ticket.points_reward = pointsReward;
    ticket.created_at = new Date();
    const attachments = await this.storageService.uploadFiles('ticket', ticket.id, reporterId, files);
    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.save(Ticket, ticket);
        if (attachments.length) await manager.save(Attachment, attachments);
      });
    } catch (error) {
      await this.storageService.deleteObjects(attachments.map((item) => item.objectKey));
      throw error;
    }

    const assigneeUser = await this.userRepo.findOne({ where: { id: assigneeId } });
    const assigneeName = assigneeUser ? assigneeUser.name : '王方超';

    const alertLevelText = ticketData.severity === 'Critical' ? '🚨【红色警报】' : '⚠️【系统故障申报】';
    await this.pushFeed('support', `${alertLevelText}${reporter.name} 申报紧急故障：${ticketData.title}。已自动分派给在岗值班员：${assigneeName}！`);

    try {
      await this.sendTicketWecomNotification(ticket, reporter.name, assigneeName, attachments.length);
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知错误';
      console.error('WeCom ticket notification failed:', error);
      await this.pushFeed('system', `【企业微信通知失败】工单“${ticket.title}”已创建，但消息推送失败：${message}`);
    }

    return this.getAppState();
  }

  async acknowledgeTicket(ticketId: string, userId?: string) {
    if (userId) {
      const user = await this.userRepo.findOne({ where: { id: userId } });
      if (user?.roleType === 'Observer') throw new ForbiddenException('观察者无法接单');
    }
    const ticket = await this.ticketRepo.findOne({ where: { id: ticketId } });
    if (!ticket || ticket.status !== 'Open') return this.getAppState();

    let quickAckReward = 0;
    const created = new Date(ticket.created_at).getTime();
    const acknowledgedAt = new Date();
    const elapsedMinutes = (acknowledgedAt.getTime() - created) / 60000;

    if (elapsedMinutes <= 10) {
      quickAckReward = 50;
    }

    ticket.status = 'Acknowledged';
    ticket.acknowledged_at = acknowledgedAt;
    ticket.mtta_minutes = Math.round(elapsedMinutes);
    ticket.quick_ack_rewarded = quickAckReward;
    await this.ticketRepo.save(ticket);

    const user = await this.userRepo.findOne({ where: { id: ticket.assigned_to } });
    if (user && quickAckReward > 0) {
      user.points_balance += quickAckReward;
      user.points_earned_lifetime += quickAckReward;
      await this.userRepo.save(user);
    }

    const userName = user ? user.name : '值班员';
    await this.pushFeed('support', `⚡【故障接单】值班员 ${userName} 已接单响应故障：${ticket.title} (响应耗时: ${Math.round(elapsedMinutes)}分钟${quickAckReward > 0 ? '，获得极速响应奖励 +50 eP' : ''})。`);

    return this.getAppState();
  }

  async resolveTicket(ticketId: string, resolutionNote: string, userId?: string) {
    if (userId) {
      const user = await this.userRepo.findOne({ where: { id: userId } });
      if (user?.roleType === 'Observer') throw new ForbiddenException('观察者无法排障结单');
    }
    const ticket = await this.ticketRepo.findOne({ where: { id: ticketId } });
    if (!ticket || ticket.status !== 'Acknowledged' || !ticket.acknowledged_at) return this.getAppState();

    const acknowledged = new Date(ticket.acknowledged_at).getTime();
    const now = Date.now();
    const elapsedMinutes = (now - acknowledged) / 60000;

    let multiplier = 1.0;
    if (elapsedMinutes <= 30) multiplier = 1.5;
    else if (elapsedMinutes <= 60) multiplier = 1.2;
    else if (elapsedMinutes > 120) multiplier = 0.7;

    const pointsEarned = Math.round(ticket.points_reward * multiplier);

    ticket.status = 'Resolved';
    ticket.resolved_at = new Date();
    ticket.resolution_note = resolutionNote;
    ticket.points_earned_actual = pointsEarned;
    ticket.mttr_minutes = Math.round(elapsedMinutes);
    await this.ticketRepo.save(ticket);

    const resolver = await this.userRepo.findOne({ where: { id: ticket.assigned_to } });
    if (resolver) {
      resolver.points_balance += pointsEarned;
      resolver.points_earned_lifetime += pointsEarned;
      await this.userRepo.save(resolver);

      await this.pushFeed('support', `✅【故障排除】值班员 ${resolver.name} 成功修复了故障：${ticket.title}。SLA 恢复耗时: ${Math.round(elapsedMinutes)}分钟，结算积分奖赏 ${pointsEarned} eP。`);
    }

    return this.getAppState();
  }

  async penalizeNegligence(ticketId: string) {
    const ticket = await this.ticketRepo.findOne({ where: { id: ticketId } });
    if (!ticket || ticket.status === 'Resolved') return this.getAppState();

    ticket.negligence_penalized = true;
    await this.ticketRepo.save(ticket);

    await this.penalizeUser(ticket.assigned_to, 100, `值班期间对紧急故障【${ticket.title}】响应不力/未及时处理`);
    return this.getAppState();
  }

  async flagSecondaryIncident(ticketId: string) {
    const ticket = await this.ticketRepo.findOne({ where: { id: ticketId } });
    if (!ticket || ticket.status !== 'Resolved') return this.getAppState();

    const resolverId = ticket.assigned_to;

    ticket.status = 'Open';
    ticket.acknowledged_at = null;
    ticket.resolved_at = null;
    ticket.resolution_note = '';
    ticket.points_earned_actual = 0;
    ticket.secondary_fault = true;
    ticket.created_at = new Date();
    await this.ticketRepo.save(ticket);

    await this.penalizeUser(resolverId, 150, `故障修复方案不过关，导致【${ticket.title}】在短时间内二次重开/引发次生故障`);
    return this.getAppState();
  }

  async updateWecomConfig(requesterId: string, url: string, mentionMobiles: string[] | string = []) {
    await this.assertAdmin(requesterId);
    const saved = await this.settingRepo.findOne({ where: { key: 'webhook_url' } });
    const normalizedUrl = url === undefined ? saved?.value || '' : url.trim();
    if (normalizedUrl && !this.isValidWecomWebhook(normalizedUrl)) {
      throw new BadRequestException('请输入有效的企业微信群机器人 Webhook 地址');
    }
    const mobiles = this.normalizeMentionMobiles(mentionMobiles);
    await this.settingRepo.save({ key: 'webhook_url', value: normalizedUrl });
    await this.settingRepo.save({ key: 'webhook_mention_mobiles', value: mobiles.join(',') });
    await this.pushFeed('system', normalizedUrl ? '【配置更新】企业微信群机器人告警通道已启用。' : '【配置更新】企业微信群机器人告警通道已停用。');
    return this.getAppState();
  }

  async testWecomWebhook(requesterId: string, url?: string, mentionMobiles: string[] | string = []) {
    await this.assertAdmin(requesterId);
    const saved = await this.settingRepo.findOne({ where: { key: 'webhook_url' } });
    const targetUrl = url?.trim() || saved?.value || '';
    if (!this.isValidWecomWebhook(targetUrl)) throw new BadRequestException('请先保存有效的企业微信 Webhook 地址');
    const savedMentions = await this.settingRepo.findOne({ where: { key: 'webhook_mention_mobiles' } });
    const mobiles = this.normalizeMentionMobiles(
      Array.isArray(mentionMobiles) && mentionMobiles.length ? mentionMobiles : savedMentions?.value || '',
    );
    await this.sendWecomText(targetUrl, '【ePoints 通道测试】\n企业微信消息推送连接正常。新项目任务和系统故障上报将自动同步到本群。', mobiles);
    return { success: true, message: '测试消息发送成功，请在企业微信群中确认' };
  }

  async getAttachmentFile(id: string) {
    const attachment = await this.attachmentRepo.findOne({ where: { id } });
    if (!attachment) throw new NotFoundException('附件不存在');
    return { attachment, stream: await this.storageService.getObject(attachment.objectKey) };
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

  private parseMissionDomainIds(data: any) {
    const primary = String(data.primaryDomainId || '').trim();
    if (!primary) throw new BadRequestException('请选择任务领域');
    return [primary];
  }

  private async matchMissionRecipients(domainIds: string[]) {
    const mappings = await this.roleDomainRepo.find({ where: { domainId: In(domainIds) } });
    const roleIds = [...new Set(mappings.map((item) => item.roleId))];
    if (!roleIds.length) return [];
    const assignments = await this.userRoleRepo.find({ where: { roleId: In(roleIds) } });
    const userIds = [...new Set(assignments.map((item) => item.userId))];
    if (!userIds.length) return [];
    const users = await this.userRepo.createQueryBuilder('user')
      .addSelect('user.phoneEncrypted')
      .where('user.id IN (:...userIds)', { userIds })
      .andWhere('user.enabled = :enabled', { enabled: true })
      .andWhere('user.availability != :leave', { leave: 'Leave' })
      .andWhere('user.roleType != :observer', { observer: 'Observer' })
      .getMany();
    const roles = await this.roleRepo.find({ where: { id: In(roleIds) } });
    return users.map((user) => {
      const matchedAssignments = assignments.filter((item) => item.userId === user.id);
      const phone = this.piiService.decrypt(user.phoneEncrypted);
      return {
        userId: user.id,
        name: user.name,
        phone,
        roleNames: [...new Set(matchedAssignments.map((item) => roles.find((role) => role.id === item.roleId)?.name).filter(Boolean))] as string[],
        matchType: 'P',
        mentioned: Boolean(phone),
      };
    });
  }

  private async sendMissionWecomNotification(mission: Mission, publisherName: string, attachmentCount = 0, domainNames: string[] = [], mentionMobiles: string[] = [], requestOrigin = '') {
    const description = (mission.description || '未填写').slice(0, 800);
    const publicWebUrl = (process.env.PUBLIC_WEB_URL || requestOrigin).trim().replace(/\/+$/, '');
    const claimUrl = publicWebUrl ? `${publicWebUrl}/?claimMission=${encodeURIComponent(mission.id)}` : '';
    const content = [
      '## 【ePoints 新项目任务】',
      `> 任务：${mission.title}`,
      `> 任务领域：${domainNames.join('、') || mission.category || '未分类'}`,
      `> 优先级：${mission.priority}`,
      `> 基础积分：${mission.base_points} eP`,
      `> 奖励倍率：${Number(mission.multiplier).toFixed(1)}x`,
      `> 发布人：${publisherName}`,
      `> 任务描述：${description}`,
      `> 附件：${attachmentCount} 个`,
      claimUrl ? `[立即认领任务](${claimUrl})` : '请进入项目任务板查看并认领任务。',
    ].join('\n');
    await this.sendConfiguredWecomMarkdown(content, mentionMobiles);
  }

  private async sendTicketWecomNotification(ticket: Ticket, reporterName: string, assigneeName: string, attachmentCount = 0) {
    const description = (ticket.description || '未填写').slice(0, 800);
    const responseRequirement = ticket.severity === 'Critical'
      ? '请在 10 分钟内进入技术保障中心确认接单。'
      : '请值班负责人尽快进入技术保障中心确认接单。';
    const content = [
      ticket.severity === 'Critical' ? '【ePoints Critical 红色警报】' : '【ePoints 系统故障上报】',
      `故障等级：${ticket.severity}`,
      `故障：${ticket.title}`,
      `上报人：${reporterName}`,
      `值班负责人：${assigneeName}`,
      `描述：${description}`,
      `附件：${attachmentCount} 个`,
      responseRequirement,
    ].join('\n');
    await this.sendConfiguredWecomText(content);
  }

  async sendServiceWecomNotification(
    record: ServiceRecord,
    customer: ExternalCustomer,
    creatorName: string,
    participants: { user: User; role: string; weight: number; phone?: string }[],
    requestOrigin = '',
  ) {
    const roleLabels: Record<string, string> = {
      'Service Owner': '服务负责人',
      'Primary Provider': '主要提供者',
      Collaborator: '协同人员',
      'On-Call Coordinator': '值班协调员',
    };
    const participantListStr = participants
      .map((p) => `${p.user.name}（${roleLabels[p.role] || p.role}，权重 ${p.weight}%）`)
      .join('、');

    const customerDisplay = customer.organization ? `${customer.name}（${customer.organization}）` : customer.name;
    const serviceModeLabel = record.serviceMode === 'On Call' ? '非工作时间值班服务' : '工作时间服务';
    const settlementModeLabel = record.settlementMode === 'Standalone' ? '独立服务结算' : '任务关联结算';
    const description = (record.description || '未填写').slice(0, 500);
    const promisedResult = (record.promisedResult || '未填写').slice(0, 500);
    const publicWebUrl = (process.env.PUBLIC_WEB_URL || requestOrigin).trim().replace(/\/+$/, '');
    const serviceUrl = publicWebUrl ? `${publicWebUrl}/?tab=service` : '';

    const timeLines: string[] = [];
    if (record.startedAt) {
      timeLines.push(`> 开始时间：${this.formatDateOnly(record.startedAt)}`);
    }
    if (record.promisedAt) {
      timeLines.push(`> 期望完成：${this.formatDateOnly(record.promisedAt)}`);
    }

    const content = [
      '## 【ePoints 新增客户服务分派】',
      `> 客户：${customerDisplay}`,
      `> 服务事项：${record.title}`,
      `> 优先级：${record.priority}`,
      `> 服务类型：${record.serviceType || '咨询支持'}`,
      `> 服务模式：${serviceModeLabel}`,
      `> 基础积分：${record.basePoints} eP (${settlementModeLabel})`,
      `> 登记人：${creatorName}`,
      `> 服务人员：${participantListStr}`,
      ...timeLines,
      `> 服务内容：${description}`,
      `> 承诺交付：${promisedResult}`,
      serviceUrl ? `[前往客户服务中心查看](${serviceUrl})` : '请相关服务人员及时进入客户服务中心跟进并受理。',
    ].join('\n');

    const mentionMobiles = participants
      .map((p) => p.phone)
      .filter((phone): phone is string => Boolean(phone));

    const textPrompt = `【服务分派提醒】${creatorName} 为客户“${customer.name}”登记了服务事项【${record.title}】。\n服务内容：${description}\n承诺交付：${promisedResult}\n请相关服务人员及时跟进并受理客户服务。`;
    await this.sendConfiguredWecomMarkdown(content, mentionMobiles, textPrompt);
  }

  private formatDateOnly(date: Date | string) {
    try {
      const d = new Date(date);
      if (isNaN(d.getTime())) return String(date);
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    } catch {
      return String(date);
    }
  }

  private async sendConfiguredWecomText(content: string, dynamicMobiles: string[] = []) {
    const webhook = await this.settingRepo.findOne({ where: { key: 'webhook_url' } });
    if (!webhook || !this.isValidWecomWebhook(webhook.value)) return;
    const mentions = await this.settingRepo.findOne({ where: { key: 'webhook_mention_mobiles' } });
    const fixedMobiles = this.normalizeMentionMobiles(mentions?.value || '');
    const mobiles = [...new Set([...fixedMobiles, ...dynamicMobiles].map((phone) => phone.startsWith('+86') && phone.length === 14 ? phone.slice(3) : phone))];
    await this.sendWecomText(webhook.value, content, mobiles);
  }

  private async sendConfiguredWecomMarkdown(content: string, dynamicMobiles: string[] = [], followUpPrompt = '请相关成员及时查看并认领新任务。') {
    const webhook = await this.settingRepo.findOne({ where: { key: 'webhook_url' } });
    if (!webhook || !this.isValidWecomWebhook(webhook.value)) return;
    await this.sendWecomMarkdown(webhook.value, content);

    if (dynamicMobiles.length) {
      await this.sendConfiguredWecomText(followUpPrompt, dynamicMobiles);
    }
  }

  private async sendWecomMarkdown(url: string, content: string) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`企业微信接口 HTTP ${response.status}`);
    const result = await response.json() as { errcode?: number; errmsg?: string };
    if (result.errcode !== 0) throw new Error(`企业微信返回 ${result.errcode}: ${result.errmsg || '未知错误'}`);
  }

  private async sendWecomText(url: string, content: string, mobiles: string[]) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content, mentioned_mobile_list: mobiles } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`企业微信接口 HTTP ${response.status}`);
    const result = await response.json() as { errcode?: number; errmsg?: string };
    if (result.errcode !== 0) throw new Error(`企业微信返回 ${result.errcode}: ${result.errmsg || '未知错误'}`);
  }

  private isValidWecomWebhook(url: string) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:'
        && parsed.hostname === 'qyapi.weixin.qq.com'
        && parsed.pathname === '/cgi-bin/webhook/send'
        && Boolean(parsed.searchParams.get('key'));
    } catch {
      return false;
    }
  }

  private maskWebhookUrl(url: string) {
    if (!this.isValidWecomWebhook(url)) return '';
    const parsed = new URL(url);
    const key = parsed.searchParams.get('key') || '';
    return `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=****${key.slice(-6)}`;
  }

  private normalizeMentionMobiles(value: string[] | string) {
    const items = Array.isArray(value) ? value : value.split(/[,，;；\s]+/);
    const mobiles = [...new Set(items.map((item) => item.trim()).filter(Boolean))];
    if (mobiles.some((mobile) => !/^\+?\d{6,20}$/.test(mobile))) {
      throw new BadRequestException('提醒手机号格式不正确，请使用逗号分隔');
    }
    return mobiles;
  }

  private async assertAdmin(userId: string) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user || user.roleType !== 'Admin') throw new ForbiddenException('仅管理员可执行此操作');
  }

  private validateRewardData(data: any) {
    const title = String(data.title || '').trim();
    const description = String(data.description || '').trim();
    const category = String(data.category || '').trim();
    const image = String(data.image || '').trim();
    const pointsCost = Number(data.points_cost);
    const inventory = Number(data.inventory);
    const levelRequired = Number(data.level_required);
    const categories = ['Hardware', 'Software', 'Training', 'Lifestyle', 'Reimbursement', 'CashOut'];
    if (!title) throw new BadRequestException('请输入商品名称');
    if (!description) throw new BadRequestException('请输入商品描述');
    if (!categories.includes(category)) throw new BadRequestException('请选择有效的商品分类');
    if (!image) throw new BadRequestException('请输入商品图标');
    if (!Number.isInteger(pointsCost) || pointsCost <= 0) throw new BadRequestException('兑换积分必须是大于 0 的整数');
    if (!Number.isInteger(inventory) || inventory < 0) throw new BadRequestException('库存必须是大于或等于 0 的整数');
    if (!Number.isInteger(levelRequired) || levelRequired < 1 || levelRequired > 5) throw new BadRequestException('起兑等级必须是 1 到 5 的整数');
    return { title, description, category, image, points_cost: pointsCost, inventory, level_required: levelRequired };
  }

  private getScheduledDutyForTime(duties: Duty[], now: Date): Duty | null {
    const formatterDate = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    const partsDate = formatterDate.formatToParts(now);
    const year = partsDate.find(p => p.type === 'year').value;
    const month = partsDate.find(p => p.type === 'month').value;
    const day = partsDate.find(p => p.type === 'day').value;
    const currentDateStr = `${year}-${month}-${day}`;

    const formatterTime = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    const partsTime = formatterTime.formatToParts(now);
    let hour = partsTime.find(p => p.type === 'hour').value;
    let minute = partsTime.find(p => p.type === 'minute').value;
    if (hour === '24') hour = '00';
    const currentTimeStr = `${hour}:${minute}`;

    for (const d of duties) {
      if (!d.duty_date) continue;
      
      const start = d.shift_start;
      const end = d.shift_end;
      
      let isActiveTime = false;
      if (start < end) {
        isActiveTime = (currentDateStr === d.duty_date && currentTimeStr >= start && currentTimeStr < end);
      } else {
        const dDate = new Date(d.duty_date + 'T12:00:00');
        const curDate = new Date(currentDateStr + 'T12:00:00');
        const diffMs = curDate.getTime() - dDate.getTime();
        const isNextDay = Math.round(diffMs / (24 * 3600 * 1000)) === 1;
        
        isActiveTime = (currentDateStr === d.duty_date && currentTimeStr >= start) || 
                       (isNextDay && currentTimeStr < end);
      }
      
      if (isActiveTime) {
        return d;
      }
    }
    return null;
  }

  async autoUpdateActiveDuty(force = false) {
    const now = Date.now();
    if (!force && now - this.lastDutyCheckAt < this.DUTY_CHECK_TTL_MS) {
      return;
    }
    if (this.dutyCheckPromise) {
      return this.dutyCheckPromise;
    }
    this.dutyCheckPromise = (async () => {
      try {
        const duties = await this.dutyRepo.find();
        if (duties.length === 0) return;

        const matchedDuty = this.getScheduledDutyForTime(duties, new Date());

        if (matchedDuty) {
          const lastActiveSetting = await this.settingRepo.findOne({ where: { key: 'last_auto_activated_duty_id' } });
          const lastActiveId = lastActiveSetting?.value || '';

          if (matchedDuty.id !== lastActiveId) {
            let onDutyName = '未分配';
            for (const d of duties) {
              const newActive = d.id === matchedDuty.id;
              if (d.is_active !== newActive) {
                d.is_active = newActive;
                await this.dutyRepo.save(d);
              }
              if (newActive) {
                const u = await this.userRepo.findOne({ where: { id: d.user_id } });
                if (u) onDutyName = u.name;
              }
            }

            if (!lastActiveSetting) {
              await this.settingRepo.save(this.settingRepo.create({ key: 'last_auto_activated_duty_id', value: matchedDuty.id }));
            } else {
              lastActiveSetting.value = matchedDuty.id;
              await this.settingRepo.save(lastActiveSetting);
            }

            await this.pushFeed('system', `【值班交接】系统根据排班表自动完成交接班，当前在岗技术值班员：${onDutyName}。`);
          }
        }
        this.lastDutyCheckAt = Date.now();
      } finally {
        this.dutyCheckPromise = null;
      }
    })();
    return this.dutyCheckPromise;
  }

  async setActiveDuty(requesterId: string, dutyId: string) {
    this.lastDutyCheckAt = 0;
    await this.assertAdmin(requesterId);
    const duties = await this.dutyRepo.find();
    let onDutyName = '未分配';
    for (const d of duties) {
      d.is_active = d.id === dutyId;
      await this.dutyRepo.save(d);
      if (d.is_active) {
        const u = await this.userRepo.findOne({ where: { id: d.user_id } });
        if (u && u.roleType === 'Observer') throw new BadRequestException('观察者不可设置为在岗值班员');
        if (u) onDutyName = u.name;
      }
    }

    const matchedDuty = this.getScheduledDutyForTime(duties, new Date());
    if (matchedDuty) {
      let lastActiveSetting = await this.settingRepo.findOne({ where: { key: 'last_auto_activated_duty_id' } });
      if (!lastActiveSetting) {
        lastActiveSetting = this.settingRepo.create({ key: 'last_auto_activated_duty_id', value: matchedDuty.id });
      } else {
        lastActiveSetting.value = matchedDuty.id;
      }
      await this.settingRepo.save(lastActiveSetting);
    }

    await this.pushFeed('system', `【值班交接】技术保障中心完成交接班，当前在岗技术值班员：${onDutyName}。`);
    return this.getAppState(requesterId);
  }

  private parseDutyInterval(dutyDate: string, shiftStart: string, shiftEnd: string): { start: number; end: number } | null {
    if (!dutyDate || !shiftStart || !shiftEnd) return null;
    const baseDate = new Date(`${dutyDate}T00:00:00+08:00`);
    if (isNaN(baseDate.getTime())) return null;
    const [sh, sm] = shiftStart.split(':').map(Number);
    const [eh, em] = shiftEnd.split(':').map(Number);
    if (isNaN(sh) || isNaN(sm) || isNaN(eh) || isNaN(em)) return null;

    const start = baseDate.getTime() + (sh * 60 + sm) * 60 * 1000;
    let end: number;
    if (shiftEnd === '24:00' || (eh === 24 && em === 0)) {
      end = baseDate.getTime() + 24 * 60 * 60 * 1000;
    } else if (eh < sh || (eh === sh && em <= sm)) {
      // 跨夜排班 (例如 22:00 -> 08:00)
      end = baseDate.getTime() + (24 * 60 + eh * 60 + em) * 60 * 1000;
    } else {
      end = baseDate.getTime() + (eh * 60 + em) * 60 * 1000;
    }
    return { start, end };
  }

  private isDutyOverlapping(d1: { duty_date: string | null; shift_start: string; shift_end: string }, d2: { duty_date: string | null; shift_start: string; shift_end: string }): boolean {
    if (!d1.duty_date || !d2.duty_date) return false;
    const r1 = this.parseDutyInterval(d1.duty_date, d1.shift_start, d1.shift_end);
    const r2 = this.parseDutyInterval(d2.duty_date, d2.shift_start, d2.shift_end);
    if (!r1 || !r2) return false;
    return r1.start < r2.end && r2.start < r1.end;
  }

  async createDuty(requesterId: string, data: { userId: string; dutyDate?: string; dutyDates?: string[]; shiftStart: string; shiftEnd: string; replaceDutyIds?: string[] }) {
    await this.assertAdmin(requesterId);
    const user = await this.userRepo.findOne({ where: { id: data.userId } });
    if (!user) throw new NotFoundException('人员不存在');
    if (user.roleType === 'Observer') throw new BadRequestException('观察者不可被排班');
    if (!data.shiftStart || !data.shiftEnd) throw new BadRequestException('请提供班次开始和结束时间');

    const rawDates = Array.isArray(data.dutyDates) && data.dutyDates.length > 0
      ? data.dutyDates
      : (data.dutyDate ? [data.dutyDate] : []);

    const dates = Array.from(new Set(rawDates.filter(Boolean)));
    if (dates.length === 0) {
      throw new BadRequestException('请提供至少一个有效的排班日期（格式 YYYY-MM-DD）');
    }

    for (const d of dates) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
        throw new BadRequestException(`排班日期格式无效：${d}，应为 YYYY-MM-DD`);
      }
    }

    // 1. 如果用户选择替换冲突排班，先删除被替换的排班记录
    if (Array.isArray(data.replaceDutyIds) && data.replaceDutyIds.length > 0) {
      for (const replaceId of data.replaceDutyIds) {
        await this.dutyRepo.delete({ id: replaceId });
      }
    }

    // 2. 校验时段唯一性：同一个时间段内，只保留一个值班人员
    const existingDuties = await this.dutyRepo.find();
    for (const dDate of dates) {
      const candidate = { duty_date: dDate, shift_start: data.shiftStart, shift_end: data.shiftEnd };
      for (const existing of existingDuties) {
        if (existing.duty_date && this.isDutyOverlapping(candidate, existing)) {
          const conflictingUser = await this.userRepo.findOne({ where: { id: existing.user_id } });
          const confName = conflictingUser?.name || '其他人员';
          throw new BadRequestException(`日期 ${dDate}（${data.shiftStart}–${data.shiftEnd}）与现有值班人员 ${confName}（${existing.shift_start}–${existing.shift_end}）存在时段冲突，请在冲突选项中处理后再保存。`);
        }
      }
    }

    // 3. 创建新增的排班记录
    const dutiesToInsert: Duty[] = [];
    for (const dDate of dates) {
      const id = `duty-${randomUUID().slice(0, 8)}`;
      const duty = this.dutyRepo.create({
        id,
        user_id: data.userId,
        duty_date: dDate,
        shift_start: data.shiftStart,
        shift_end: data.shiftEnd,
        is_active: false,
      });
      dutiesToInsert.push(duty);
    }
    await this.dutyRepo.save(dutiesToInsert);

    // 4. 自动刷新当前在岗状态
    await this.autoUpdateActiveDuty();

    // 5. 发布系统消息动态
    if (dates.length === 1) {
      await this.pushFeed('system', `【排班更新】管理员为 ${user.name} 新增了 ${dates[0]} 的值班排班（${data.shiftStart}–${data.shiftEnd}）。`);
    } else {
      const sortedDates = [...dates].sort();
      await this.pushFeed('system', `【排班更新】管理员为 ${user.name} 批量新增了 ${sortedDates.length} 天的值班排班（${sortedDates[0]} 至 ${sortedDates[sortedDates.length - 1]}，时段：${data.shiftStart}–${data.shiftEnd}）。`);
    }

    return this.getAppState(requesterId);
  }

  async deleteDuty(requesterId: string, dutyId: string) {
    await this.assertAdmin(requesterId);
    const duty = await this.dutyRepo.findOne({ where: { id: dutyId } });
    if (!duty) throw new NotFoundException('排班记录不存在');
    if (duty.is_active) throw new BadRequestException('当前在岗的排班记录不能删除，请先切换到其他人值班后再删除');
    await this.dutyRepo.delete({ id: dutyId });
    return this.getAppState(requesterId);
  }

  async resetData(requesterId: string) {
    await this.assertAdmin(requesterId);
    const usersWithAvatars = await this.userRepo.createQueryBuilder('user').addSelect('user.avatarObjectKey').getMany();
    const attachments = await this.attachmentRepo.find();
    await this.storageService.deleteObjects(usersWithAvatars.map((user) => user.avatarObjectKey).filter((key): key is string => Boolean(key)));
    await this.storageService.deleteObjects(attachments.map((item) => item.objectKey));
    
    // Clear customer service records and related entries
    await this.dataSource.query('DELETE FROM service_evaluations');
    await this.dataSource.query('DELETE FROM service_feedback');
    await this.dataSource.query('DELETE FROM service_participants');
    await this.dataSource.query('DELETE FROM service_mission_links');
    await this.dataSource.query('DELETE FROM service_records');
    await this.dataSource.query('DELETE FROM external_customers');

    await this.pointLedgerRepo.delete({});
    await this.attachmentRepo.delete({});
    await this.missionRecipientRepo.delete({});
    await this.missionDomainRepo.delete({});
    await this.userRoleRepo.delete({});
    await this.credentialRepo.delete({});
    await this.userRepo.delete({});
    await this.missionRepo.delete({});
    await this.rewardRepo.delete({});
    await this.transactionRepo.delete({});
    await this.ticketRepo.delete({});
    await this.feedRepo.delete({});
    await this.settingRepo.delete({});
    await this.dutyRepo.delete({});

    const seedService = new DatabaseSeedService(
      this.userRepo,
      this.missionRepo,
      this.rewardRepo,
      this.dutyRepo,
      this.ticketRepo,
      this.feedRepo,
      this.settingRepo,
      this.credentialRepo,
    );
    await seedService.onApplicationBootstrap();
    await this.userRoleRepo.save([
      { id: 'u-2:r-ops', userId: 'u-2', roleId: 'r-ops', isPrimary: true, level: 1 },
    ]);
    const seededMissions = await this.missionRepo.find();
    const categoryDomain: Record<string, string> = { Development: 'd-software', Design: 'd-software', QA: 'd-software', Operations: 'd-cloud' };
    await this.missionDomainRepo.save(seededMissions.map((mission) => ({
      id: `${mission.id}:${categoryDomain[mission.category] || 'd-software'}`,
      missionId: mission.id,
      domainId: categoryDomain[mission.category] || 'd-software',
      isPrimary: true,
    })));
    return this.getAppState();
  }
}
