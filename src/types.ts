export type ContractStatus = "active" | "expired" | "cancelled" | "deleted";

export interface Contract {
  id: string;
  userName: string;
  expiresAt: Date;
  description: string;
  reminderDaysBefore: number;
  status: ContractStatus;
}

export interface ContractRow {
  id: string;
  user_name: string;
  expires_at: string;
  description: string;
  reminder_days_before: number;
  status: ContractStatus;
}

export interface AppConfig {
  databasePath: string;
  outputPath: string;
  host: string;
  port: number;
  calendarName: string;
  webhookSecret?: string;
  calendarToken?: string;
  adminToken?: string;
  corsOrigin?: string;
  maxBodyBytes: number;
}

export interface IncomingContract {
  id: string;
  userName: string;
  expiresAt: Date;
  description: string;
  reminderDaysBefore: number;
}

export interface ContractChange {
  id: string;
  before?: ContractSnapshot;
  after?: ContractSnapshot;
}

export interface ContractSnapshot {
  id: string;
  userName: string;
  expiresAt: string;
  description: string;
  reminderDaysBefore: number;
}

export interface SyncResult {
  snapshotId: string;
  itemCount: number;
  added: ContractChange[];
  modified: ContractChange[];
  deleted: ContractChange[];
}
