export type AccountRole = 'app_admin' | 'department_admin' | 'sec' | 'supervisor';

/** Named SEC inspection is restricted to supervisors and existing app administrators. */
export function canInspectSEC(role: AccountRole) {
  return role === 'supervisor' || role === 'app_admin';
}

export function isAdminRole(role: AccountRole) {
  return role === 'app_admin' || role === 'department_admin';
}

/** Supervisors can inspect SEC dashboards and manage only their own login/privacy. */
export function supervisorRouteAllowed(route: string, method: string) {
  if (method === 'GET') return ['/me', '/dashboard', '/supervisor/people', '/privacy/requests', '/privacy/export'].includes(route)||/^\/supervisor\/groups\/(HE|DA|IM|LH|ST)$/.test(route);
  return method === 'POST' && ['/auth/logout', '/auth/password', '/auth/recovery-password', '/notice', '/privacy/requests'].includes(route);
}
