import SparkMD5 from 'spark-md5';
import { apiClient } from './client';

export interface UserRole {
  id: number;
  name: string;
  superAdmin?: boolean;
  permissions?: { name: string }[];
}

export interface ManagedUser {
  id: number;
  login: string;
  name?: string;
  email?: string;
  userRole: UserRole;
  allConfigAvailable: boolean;
  configurations?: { id: number; name: string }[];
}

export const listUsers = () => apiClient.get<ManagedUser[]>('/private/users/all');
export const listUserRoles = () => apiClient.get<UserRole[]>('/private/users/roles');
export const removeUser = (id: number) => apiClient.del('/private/users/other/' + id);

export function saveManager(user: {
  id?: number;
  login: string;
  name: string;
  email: string;
  role: UserRole;
  configurations: { id: number; name: string }[];
  password: string;
}) {
  return apiClient.put('/private/users', {
    id: user.id,
    login: user.login.trim(),
    name: user.name.trim(),
    email: user.email.trim(),
    userRole: { id: user.role.id },
    allConfigAvailable: false,
    allDevicesAvailable: true,
    configurations: user.configurations,
    ...(user.password ? { newPassword: SparkMD5.hash(user.password).toUpperCase() } : {}),
  });
}
