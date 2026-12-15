import { calculateMissionAdjustment, calculateServicePoints, calculateServiceScore, CustomerServiceService } from './customer-service.service';

describe('customer service scoring rules', () => {
  it('weights customer outcome highest', () => {
    expect(calculateServiceScore([100, 80])).toBe(92);
    expect(calculateServiceScore([80, 100])).toBe(88);
  });

  it.each([
    [90, 110],
    [80, 100],
    [70, 100],
    [69, 80],
  ])('converts score %i to the configured point tier', (score, expected) => {
    expect(calculateServicePoints(100, score)).toBe(expected);
  });

  it('adjusts linked mission points by quality score', () => {
    expect(calculateMissionAdjustment(600, 92)).toBe(60);
    expect(calculateMissionAdjustment(600, 80)).toBe(0);
    expect(calculateMissionAdjustment(600, 65)).toBe(-120);
  });
});

describe('CustomerServiceService createRecord notifications', () => {
  let service: CustomerServiceService;
  let lastTransactionManager: any;
  const mockCustomerRepo = {
    findOne: jest.fn(),
    find: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
  const mockRecordRepo = {
    find: jest.fn(),
    findOne: jest.fn(),
    findAndCount: jest.fn(),
    count: jest.fn(),
    save: jest.fn(),
  };
  const mockParticipantRepo = {
    find: jest.fn(),
    exists: jest.fn(),
  };
  const mockFeedbackRepo = {
    find: jest.fn(),
  };
  const mockEvaluationRepo = {
    find: jest.fn(),
  };
  const mockLedgerRepo = {
    find: jest.fn(),
  };
  const mockUserRepo = {
    find: jest.fn(),
    findOne: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
  const mockDutyRepo = {
    findOne: jest.fn(),
  };
  const mockMissionRepo = {
    find: jest.fn(),
  };
  const mockMissionLinkRepo = {
    find: jest.fn(),
  };
  const mockAttachmentRepo = {
    find: jest.fn(),
  };
  const mockStorageService = {
    uploadFiles: jest.fn(),
    deleteObjects: jest.fn(),
  };
  const mockPiiService = {
    decrypt: jest.fn((val) => `decrypted-${val}`),
    mask: jest.fn((val) => val),
  };
  const mockDataSource = {
    transaction: jest.fn(async (callback) => {
      lastTransactionManager = {
        save: jest.fn((_entityClass, entity) => Promise.resolve(entity)),
        create: jest.fn((_entityClass, entity) => entity),
        delete: jest.fn(() => Promise.resolve()),
      };
      return callback(lastTransactionManager);
    }),
  };
  const mockEpointsService = {
    autoUpdateActiveDuty: jest.fn(),
    sendServiceWecomNotification: jest.fn(),
    pushFeed: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    lastTransactionManager = null;
    mockEpointsService.autoUpdateActiveDuty.mockResolvedValue(undefined);
    mockEpointsService.sendServiceWecomNotification.mockResolvedValue(undefined);
    mockEpointsService.pushFeed.mockResolvedValue(undefined);
    mockAttachmentRepo.find.mockResolvedValue([]);
    mockStorageService.uploadFiles.mockResolvedValue([]);
    mockStorageService.deleteObjects.mockResolvedValue(undefined);
    service = new CustomerServiceService(
      mockCustomerRepo as any,
      mockRecordRepo as any,
      mockParticipantRepo as any,
      mockFeedbackRepo as any,
      mockEvaluationRepo as any,
      mockLedgerRepo as any,
      mockUserRepo as any,
      mockDutyRepo as any,
      mockMissionRepo as any,
      mockMissionLinkRepo as any,
      mockAttachmentRepo as any,
      mockStorageService as any,
      mockPiiService as any,
      mockDataSource as any,
      mockEpointsService as any,
    );
  });

  const mockEmptyCenter = (requester: any, users: any[] = [requester]) => {
    mockUserRepo.findOne.mockResolvedValue(requester);
    mockParticipantRepo.find.mockResolvedValue([]);
    mockRecordRepo.find.mockResolvedValue([]);
    mockCustomerRepo.createQueryBuilder.mockReturnValue({
      addSelect: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    });
    mockUserRepo.find.mockResolvedValue(users);
    mockLedgerRepo.find.mockResolvedValue([]);
    mockDutyRepo.findOne.mockResolvedValue(null);
    mockMissionRepo.find.mockResolvedValue([]);
    mockAttachmentRepo.find.mockResolvedValue([]);
  };

  it('sends WeCom notification to service participants on createRecord', async () => {
    const creatorUser = { id: 'u-2', name: '王方超', roleType: 'Admin', enabled: true };
    const participantUser = { id: 'u-3', name: '张工', phoneEncrypted: 'enc-13800138000', enabled: true, availability: 'Available' };
    const customer = { id: 'c-1', name: '某某科技有限公司', organization: '技术部', enabled: true };

    mockUserRepo.findOne.mockResolvedValue(creatorUser);
    mockCustomerRepo.findOne.mockResolvedValue(customer);

    const mockQueryBuilder = {
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([participantUser]),
    };
    mockUserRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

    // Mock getCenter dependencies
    mockParticipantRepo.find.mockResolvedValue([]);
    mockRecordRepo.find.mockResolvedValue([]);
    mockCustomerRepo.createQueryBuilder.mockReturnValue({
      addSelect: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    });
    mockUserRepo.find.mockResolvedValue([creatorUser, participantUser]);
    mockLedgerRepo.find.mockResolvedValue([]);
    mockDutyRepo.findOne.mockResolvedValue(null);
    mockMissionRepo.find.mockResolvedValue([]);

    const payload = {
      customerId: 'c-1',
      title: '生产环境部署技术支持',
      description: '协助客户完成生产环境首次部署',
      promisedResult: '系统正常上线并输出运维文档',
      priority: 'P1',
      serviceMode: 'Work Hours',
      settlementMode: 'Standalone',
      basePoints: 120,
      participants: [
        { userId: 'u-3', participantRole: 'Service Owner', contributionWeight: 100, responsibility: '全面负责技术支持与交付' },
      ],
    };

    await service.createRecord('u-2', payload, 'http://localhost:5173');

    expect(mockEpointsService.sendServiceWecomNotification).toHaveBeenCalledTimes(1);
    const [savedRecord, notifiedCustomer, creatorName, participants, origin] = mockEpointsService.sendServiceWecomNotification.mock.calls[0];
    expect(savedRecord.title).toBe('生产环境部署技术支持');
    expect(savedRecord.priority).toBe('P1');
    expect(savedRecord.basePoints).toBe(120);
    expect(notifiedCustomer.name).toBe('某某科技有限公司');
    expect(creatorName).toBe('王方超');
    expect(origin).toBe('http://localhost:5173');
    expect(participants).toHaveLength(1);
    expect(participants[0].user.id).toBe('u-3');
    expect(participants[0].phone).toBe('decrypted-enc-13800138000');
    expect(participants[0].role).toBe('Service Owner');
  });

  it('saves uploaded attachments against the created service record', async () => {
    const creatorUser = { id: 'u-2', name: '王方超', roleType: 'Admin', enabled: true };
    const participantUser = { id: 'u-3', name: '张工', phoneEncrypted: 'enc-13800138000', enabled: true, availability: 'Available' };
    const customer = { id: 'c-1', name: '某某科技有限公司', organization: '技术部', enabled: true };
    const uploadedAttachment = {
      id: 'att-1',
      ownerType: 'service',
      ownerId: 'sr-any',
      originalName: '需求说明.pdf',
      objectKey: 'service/2026/08/att-1.pdf',
      mimeType: 'application/pdf',
      fileSize: 128,
      checksum: 'hash',
      isImage: false,
      uploadedBy: 'u-2',
    };

    mockUserRepo.findOne.mockResolvedValue(creatorUser);
    mockCustomerRepo.findOne.mockResolvedValue(customer);
    mockUserRepo.createQueryBuilder.mockReturnValue({
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([participantUser]),
    });
    mockEmptyCenter(creatorUser, [creatorUser, participantUser]);
    mockStorageService.uploadFiles.mockResolvedValue([uploadedAttachment]);

    await service.createRecord('u-2', {
      customerId: 'c-1',
      title: '带附件的客户服务',
      description: '协助客户确认需求材料',
      promisedResult: '输出处理结果',
      priority: 'P2',
      serviceMode: 'Work Hours',
      settlementMode: 'Standalone',
      basePoints: 100,
      participants: [
        { userId: 'u-3', participantRole: 'Service Owner', contributionWeight: 100, responsibility: '负责处理' },
      ],
    }, '', [{ originalname: '需求说明.pdf' }] as any);

    expect(mockStorageService.uploadFiles).toHaveBeenCalledWith('service', expect.stringMatching(/^sr-/), 'u-2', expect.any(Array));
    expect(lastTransactionManager.save).toHaveBeenCalledWith(expect.anything(), [uploadedAttachment]);
  });

  it('handles WeCom notification failure gracefully without interrupting service creation', async () => {
    const creatorUser = { id: 'u-2', name: '王方超', roleType: 'Admin', enabled: true };
    const participantUser = { id: 'u-3', name: '张工', phoneEncrypted: 'enc-13800138000', enabled: true, availability: 'Available' };
    const customer = { id: 'c-1', name: '某某科技有限公司', enabled: true };

    mockUserRepo.findOne.mockResolvedValue(creatorUser);
    mockCustomerRepo.findOne.mockResolvedValue(customer);

    const mockQueryBuilder = {
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([participantUser]),
    };
    mockUserRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

    mockParticipantRepo.find.mockResolvedValue([]);
    mockRecordRepo.find.mockResolvedValue([]);
    mockCustomerRepo.createQueryBuilder.mockReturnValue({
      addSelect: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    });
    mockUserRepo.find.mockResolvedValue([creatorUser, participantUser]);
    mockLedgerRepo.find.mockResolvedValue([]);
    mockDutyRepo.findOne.mockResolvedValue(null);
    mockMissionRepo.find.mockResolvedValue([]);

    mockEpointsService.sendServiceWecomNotification.mockRejectedValue(new Error('Webhook 网络连接超时'));
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const payload = {
      customerId: 'c-1',
      title: '日常运维答疑',
      description: '日常技术问题沟通',
      promisedResult: '解答客户技术疑问',
      priority: 'Normal',
      serviceMode: 'Work Hours',
      settlementMode: 'Standalone',
      basePoints: 100,
      participants: [
        { userId: 'u-3', participantRole: 'Service Owner', contributionWeight: 100, responsibility: '负责解答' },
      ],
    };

    try {
      const result = await service.createRecord('u-2', payload);
      expect(result).toBeDefined();
      expect(mockEpointsService.pushFeed).toHaveBeenCalledWith(
        'system',
        expect.stringContaining('【企业微信通知失败】服务“日常运维答疑”已登记，但消息推送失败：Webhook 网络连接超时'),
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('allows the assigned participant to accept a newly assigned service record', async () => {
    const participant = { id: 'u-3', name: '张工', roleType: 'Engineer', enabled: true };
    const record = { id: 'sr-1', status: 'New', startedAt: null, returnReason: '旧原因', returnedAt: new Date() };
    mockRecordRepo.findOne.mockResolvedValue(record);
    mockParticipantRepo.exists.mockResolvedValue(true);
    mockRecordRepo.save.mockImplementation(async (item) => item);
    mockEmptyCenter(participant);

    await service.transitionRecord('u-3', 'sr-1', { status: 'Accepted' });

    expect(record.status).toBe('Accepted');
    expect(record.startedAt).toBeInstanceOf(Date);
    expect(record.returnReason).toBeNull();
    expect(record.returnedAt).toBeNull();
    expect(mockRecordRepo.save).toHaveBeenCalledWith(record);
  });

  it('allows the assigned participant to return a service record with a reason', async () => {
    const participant = { id: 'u-3', name: '张工', roleType: 'Engineer', enabled: true };
    const record = {
      id: 'sr-1',
      status: 'New',
      completedAt: new Date(),
      customerConfirmedAt: new Date(),
      resultSummary: '旧结果',
      returnReason: null,
      returnedAt: null,
      customerSatisfaction: 'Satisfied',
    };
    mockRecordRepo.findOne.mockResolvedValue(record);
    mockParticipantRepo.exists.mockResolvedValue(true);
    mockRecordRepo.save.mockImplementation(async (item) => item);
    mockEmptyCenter(participant);

    await service.transitionRecord('u-3', 'sr-1', { status: 'Returned', returnReason: '需要数据库权限人员处理' });

    expect(record.status).toBe('Returned');
    expect(record.returnReason).toBe('需要数据库权限人员处理');
    expect(record.returnedAt).toBeInstanceOf(Date);
    expect(record.completedAt).toBeNull();
    expect(record.customerConfirmedAt).toBeNull();
    expect(record.resultSummary).toBeNull();
    expect(record.customerSatisfaction).toBeNull();
  });

  it('lets an admin edit a returned record and reassign it back to pending acceptance', async () => {
    const admin = { id: 'u-2', name: '王方超', roleType: 'Admin', enabled: true };
    const participantUser = { id: 'u-4', name: '李工', phoneEncrypted: 'enc-13900139000', enabled: true, availability: 'Available' };
    const customer = { id: 'c-1', name: '某某科技有限公司', organization: '技术部', enabled: true };
    const record = {
      id: 'sr-1',
      customerId: 'c-old',
      title: '旧标题',
      serviceType: '咨询支持',
      description: '旧需求',
      promisedResult: '旧承诺',
      priority: 'P3',
      serviceMode: 'Work Hours',
      settlementMode: 'Standalone',
      basePoints: 100,
      startedAt: null,
      promisedAt: null,
      completedAt: null,
      customerConfirmedAt: null,
      resultSummary: null,
      returnReason: '人员不匹配',
      returnedAt: new Date(),
      customerSatisfaction: null,
      status: 'Returned',
    };
    mockUserRepo.findOne.mockResolvedValue(admin);
    mockRecordRepo.findOne.mockResolvedValue(record);
    mockCustomerRepo.findOne.mockResolvedValue(customer);
    mockUserRepo.createQueryBuilder.mockReturnValue({
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([participantUser]),
    });
    mockEmptyCenter(admin, [admin, participantUser]);

    await service.updateReturnedRecord('u-2', 'sr-1', {
      customerId: 'c-1',
      title: '重新分配后的服务',
      serviceType: '运维保障',
      description: '更新后的客户需求',
      promisedResult: '更新后的交付承诺',
      priority: 'P1',
      serviceMode: 'Work Hours',
      settlementMode: 'Standalone',
      basePoints: 150,
      participants: [
        { userId: 'u-4', participantRole: 'Service Owner', contributionWeight: 100, responsibility: '重新负责交付' },
      ],
    });

    expect(record.status).toBe('New');
    expect(record.title).toBe('重新分配后的服务');
    expect(record.customerId).toBe('c-1');
    expect(record.returnReason).toBeNull();
    expect(record.returnedAt).toBeNull();
    expect(lastTransactionManager.delete).toHaveBeenCalledWith(expect.anything(), { serviceRecordId: 'sr-1' });
    expect(mockEpointsService.sendServiceWecomNotification).toHaveBeenCalledTimes(1);
  });

  it('updates points_balance and points_earned_lifetime when adding feedback', async () => {
    const admin = { id: 'u-2', name: '王方超', roleType: 'Admin', enabled: true };
    const participantUser = {
      id: 'u-5',
      name: '刘志松',
      roleType: 'Engineer',
      enabled: true,
      points_balance: 0,
      points_earned_lifetime: 0,
    };
    const record = {
      id: 'sr-10',
      title: '资源整理',
      settlementMode: 'Standalone',
      basePoints: 500,
      status: 'Pending Evaluation',
    };
    const participant = {
      id: 'sp-10',
      serviceRecordId: 'sr-10',
      userId: 'u-5',
      contributionWeight: 100,
    };

    mockEmptyCenter(admin, [admin, participantUser]);
    mockUserRepo.findOne.mockImplementation(async ({ where }: any) => {
      if (where.id === 'u-2') return admin;
      if (where.id === 'u-5') return participantUser;
      return null;
    });
    mockRecordRepo.findOne.mockResolvedValue(record);
    mockParticipantRepo.find.mockResolvedValue([participant]);
    mockFeedbackRepo.create = jest.fn((entity) => entity);
    mockFeedbackRepo.save = jest.fn(async (entity) => entity);

    mockDataSource.transaction = jest.fn(async (callback) => {
      lastTransactionManager = {
        exists: jest.fn().mockResolvedValue(false),
        create: jest.fn((_cls, entity) => entity),
        save: jest.fn(async (_cls, entity) => entity),
        findOne: jest.fn(async (_cls, { where }: any) => {
          if (where.id === 'u-5') return participantUser;
          return null;
        }),
      };
      return callback(lastTransactionManager);
    });

    await service.addFeedback('u-2', 'sr-10', {
      satisfactionLevel: 'Satisfied',
      content: '1、响应及时。2、态度良好。',
    });

    expect(participantUser.points_balance).toBe(550);
    expect(participantUser.points_earned_lifetime).toBe(550);
    expect(record.status).toBe('Evaluated');
    expect(lastTransactionManager.save).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        pointsAwarded: 550,
        isSynced: true,
      }),
    );
  });

  it('awards flat base points for Neutral feedback and deducts 20% for Dissatisfied', async () => {
    // Neutral test: 500 base points * 1.0 = 500
    expect(calculateServicePoints(500, 80)).toBe(500);
    expect(calculateMissionAdjustment(500, 80)).toBe(0);

    // Dissatisfied test: 500 base points * 0.8 = 400 (-20%)
    expect(calculateServicePoints(500, 60)).toBe(400);
    expect(calculateMissionAdjustment(500, 60)).toBe(-100);
  });

  describe('updateRecordPoints', () => {
    it('allows admin to modify base points on an un-evaluated record and logs feed', async () => {
      const admin = { id: 'u-2', name: '王方超', roleType: 'Admin', enabled: true };
      const record = {
        id: 'sr-100',
        title: '测试服务',
        basePoints: 100,
        status: 'New',
        createdBy: 'u-2',
        settlementMode: 'Standalone',
      };

      mockEmptyCenter(admin);
      mockUserRepo.findOne.mockImplementation(async ({ where }: any) => {
        if (where.id === 'u-2') return admin;
        return null;
      });
      mockRecordRepo.findOne.mockResolvedValue(record);
      mockEvaluationRepo.find.mockResolvedValue([]);

      mockDataSource.transaction = jest.fn(async (callback) => {
        lastTransactionManager = {
          save: jest.fn(async (_cls, entity) => entity),
          create: jest.fn((_cls, entity) => entity),
        };
        return callback(lastTransactionManager);
      });

      await service.updateRecordPoints('u-2', 'sr-100', { basePoints: 250 });

      expect(record.basePoints).toBe(250);
      expect(lastTransactionManager.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        id: 'sr-100',
        basePoints: 250,
      }));
      expect(lastTransactionManager.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        type: 'service',
        message: expect.stringContaining('将服务“测试服务”的基础积分从 100 eP 修改为 250 eP'),
      }));
    });

    it('rejects non-admin non-creator or invalid points', async () => {
      const normalUser = { id: 'u-8', name: '普通员工', roleType: 'Engineer', enabled: true };
      const record = {
        id: 'sr-101',
        title: '他人服务',
        basePoints: 100,
        status: 'New',
        createdBy: 'u-2',
      };

      mockEmptyCenter(normalUser);
      mockUserRepo.findOne.mockResolvedValue(normalUser);
      mockRecordRepo.findOne.mockResolvedValue(record);

      await expect(service.updateRecordPoints('u-8', 'sr-101', { basePoints: 200 }))
        .rejects.toThrow('仅管理员或登记人可以修改服务积分');

      const admin = { id: 'u-2', name: '王方超', roleType: 'Admin', enabled: true };
      mockUserRepo.findOne.mockResolvedValue(admin);

      await expect(service.updateRecordPoints('u-2', 'sr-101', { basePoints: -50 }))
        .rejects.toThrow('基础积分必须为 0 至 1000 的整数');

      await expect(service.updateRecordPoints('u-2', 'sr-101', { basePoints: 1500 }))
        .rejects.toThrow('基础积分必须为 0 至 1000 的整数');

      const cancelledRecord = { ...record, status: 'Cancelled' };
      mockRecordRepo.findOne.mockResolvedValue(cancelledRecord);
      await expect(service.updateRecordPoints('u-2', 'sr-101', { basePoints: 200 }))
        .rejects.toThrow('已取消的服务记录不可修改积分');
    });

    it('recalculates points and adjusts user balance and ledger for evaluated records', async () => {
      const admin = { id: 'u-2', name: '王方超', roleType: 'Admin', enabled: true };
      const participantUser = {
        id: 'u-5',
        name: '刘志松',
        roleType: 'Engineer',
        enabled: true,
        points_balance: 110,
        points_earned_lifetime: 110,
      };
      const record = {
        id: 'sr-102',
        title: '已结算服务',
        settlementMode: 'Standalone',
        basePoints: 100,
        status: 'Evaluated',
        createdBy: 'u-2',
      };
      const participant = {
        id: 'sp-102',
        serviceRecordId: 'sr-102',
        userId: 'u-5',
        contributionWeight: 100,
      };
      const evaluation = {
        id: 'se-102',
        serviceRecordId: 'sr-102',
        participantId: 'sp-102',
        totalScore: 95, // multiplier 1.1
        pointsAwarded: 110,
      };

      mockEmptyCenter(admin, [admin, participantUser]);
      mockUserRepo.findOne.mockImplementation(async ({ where }: any) => {
        if (where.id === 'u-2') return admin;
        if (where.id === 'u-5') return participantUser;
        return null;
      });
      mockRecordRepo.findOne.mockResolvedValue(record);
      mockEvaluationRepo.find.mockResolvedValue([evaluation]);
      mockParticipantRepo.find.mockResolvedValue([participant]);

      mockDataSource.transaction = jest.fn(async (callback) => {
        lastTransactionManager = {
          create: jest.fn((_cls, entity) => entity),
          save: jest.fn(async (_cls, entity) => entity),
          findOne: jest.fn(async (_cls, { where }: any) => {
            if (where.id === 'u-5') return participantUser;
            return null;
          }),
        };
        return callback(lastTransactionManager);
      });

      // Change basePoints from 100 to 200:
      // new awarded = round(200 * 100% * 1.1) = 220
      // delta = 220 - 110 = +110
      await service.updateRecordPoints('u-2', 'sr-102', { basePoints: 200 });

      expect(record.basePoints).toBe(200);
      expect(evaluation.pointsAwarded).toBe(220);
      expect(participantUser.points_balance).toBe(220);
      expect(participantUser.points_earned_lifetime).toBe(220);

      expect(lastTransactionManager.save).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          userId: 'u-5',
          pointsDelta: 110,
          sourceType: 'service_standalone',
          reason: expect.stringContaining('从 100 eP 修改为 200 eP 重新核算'),
        }),
      );
    });
  });

  describe('getCenter and getArchivedRecords performance optimization', () => {
    it('projects only required columns on users and missions and returns archivedCount without loading archived records', async () => {
      const admin = { id: 'u-2', name: '管理员', role: '管理员', roleType: 'Admin', availability: 'Available', enabled: true };
      mockEmptyCenter(admin, [admin]);
      mockRecordRepo.count.mockResolvedValue(42);

      const center = await service.getCenter('u-2');

      expect(mockUserRepo.find).toHaveBeenCalledWith({
        select: { id: true, name: true, role: true, availability: true, enabled: true },
      });
      expect(mockMissionRepo.find).toHaveBeenCalledWith({
        select: { id: true, title: true, base_points: true, status: true, assigned_to: true },
      });
      expect(center.archivedCount).toBe(42);
      expect(center.archivedLoaded).toBe(false);
    });

    it('paginates archived service records with hasMore flag', async () => {
      const admin = { id: 'u-2', name: '管理员', role: '管理员', roleType: 'Admin', availability: 'Available', enabled: true };
      const archivedItem = { id: 'sr-old-1', customerId: 'c-1', title: '历史工单', status: 'Completed', createdAt: new Date() };
      mockUserRepo.findOne.mockResolvedValue(admin);
      mockRecordRepo.findAndCount.mockResolvedValue([[archivedItem], 25]);
      mockCustomerRepo.createQueryBuilder.mockReturnValue({
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([{ id: 'c-1', name: '客户A', organization: 'Org', contactName: '张三', contactPhoneEncrypted: null, servicePreferences: null, enabled: true }]),
      });
      mockParticipantRepo.find.mockResolvedValue([]);
      mockFeedbackRepo.find.mockResolvedValue([]);
      mockMissionLinkRepo.find.mockResolvedValue([]);
      mockAttachmentRepo.find.mockResolvedValue([]);

      const page1 = await service.getArchivedRecords('u-2', 1, 20);

      expect(mockRecordRepo.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0,
          take: 20,
          order: { createdAt: 'DESC' },
        }),
      );
      expect(page1.records).toHaveLength(1);
      expect(page1.total).toBe(25);
      expect(page1.hasMore).toBe(true);
    });
  });
});
