import { DEFAULT_ROLE, type User, type UserId } from './types.js';

export const formatUser = (user: User): string => {
  return `${user.name} (${user.role})`;
};

export class UserService {
  private readonly users = new Map<UserId, User>();

  addUser(id: UserId, name: string): User {
    const user: User = { id, name, role: DEFAULT_ROLE };
    this.users.set(id, user);
    return user;
  }

  getUser(id: UserId): User | undefined {
    return this.users.get(id);
  }
}

export default UserService;
