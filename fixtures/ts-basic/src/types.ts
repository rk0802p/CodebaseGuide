export enum Role {
  Admin = 'admin',
  Member = 'member',
}

export type UserId = string;

export interface User {
  id: UserId;
  name: string;
  role: Role;
}

export const DEFAULT_ROLE = Role.Member;
