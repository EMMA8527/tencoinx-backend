/** Runtime shape of Notification rows — avoids stale @prisma/client IDE types */
export type NotificationRecord = {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  read: boolean;
  metaData: unknown;
  createdAt: Date;
};

export type NotificationDelegate = {
  findMany(args: {
    where?: Record<string, unknown>;
    orderBy?: Record<string, unknown>;
    take?: number;
  }): Promise<NotificationRecord[]>;
  create(args: {
    data: Record<string, unknown>;
  }): Promise<NotificationRecord>;
};
