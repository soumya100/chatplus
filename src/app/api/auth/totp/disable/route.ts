// Retired authentication protocol. Do not restore legacy security-state writes.
export async function POST() {
  return Response.json({ message: "This authentication endpoint has been retired. Refresh the application and use the current sign-in or security settings." }, { status: 410 })
}
