import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from './AuthContext';
import { isConfigurationScoped } from '../api/auth';

/** Guards nested routes, redirecting unauthenticated users to /login. */
export function ProtectedRoute() {
  const { isAuthenticated, user } = useAuth();
  const location = useLocation();

  if (!isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  if (isConfigurationScoped(user) && location.pathname.startsWith("/apps")) return <Navigate to="/configs" replace />;
  return <Outlet />;
}
