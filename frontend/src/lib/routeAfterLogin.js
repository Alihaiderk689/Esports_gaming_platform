
// Organizers (any application status) always land on their dashboard, never the
// public landing page — only a non-organizer's own redirect-origin ("from") wins.
export async function routeAfterLogin(navigate, loggedInUser, from = "/") {
  if (loggedInUser?.is_staff) {
    navigate("/admin", { replace: true });
    return;
  }
  // Non-null for any application status (pending/approved/rejected), which is
  // exactly the "organizers always land on their dashboard" rule above.
  if (loggedInUser?.organizer_status) {
    navigate("/dashboard", { replace: true });
  } else {
    navigate(from, { replace: true });
  }
}
