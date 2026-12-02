export * from './types.js';
export { UserService } from './user-service.js';
import { UserService, formatUser } from './user-service.js';

export function bootstrap(): string {
  const svc = new UserService();
  const user = svc.addUser('1', 'Ada');
  return formatUser(user);
}
