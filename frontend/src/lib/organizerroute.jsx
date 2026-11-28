import { Navigate, Outlet } from "react-router-dom";
import { useAuth } from "./appauth";

// `requireOrganizer` skips the is_staff bypass below — use it for actions that
// require an actual Organizer profile (e.g. creating a tournament, which the
// backend's IsApprovedOrganizer permission ties to organizer_profile, not
// is_staff), so staff without one aren't waved through the route only to hit
// a 403 on submit.
export default function OrganizerOrAdminRoute({ requireOrganizer = false, redirectTo = "/tournaments" }) {
  const { user, loading } = useAuth();

  // Resolved from the session instead of a per-navigation request to
  // /api/organizer/status/ (which answers "no" with a 404, so every non-organizer
  // hitting a guarded route logged a console error). As a side effect the guard no
  // longer flashes its spinner while a request is in flight.
  const allowed = Boolean(
    user && ((user.is_staff && !requireOrganizer) || user.organizer_status === "approved"),
  );

  if (loading) {
    return (
      <div className="fixed inset-0 grid place-items-center bg-background">
        <div className="w-10 h-10 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  if (!allowed) {
    return <Navigate to={redirectTo} replace />;
  }

  return <Outlet />;
}
