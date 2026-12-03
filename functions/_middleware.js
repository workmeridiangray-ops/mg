// Send every request on the bare domain to the www version with a permanent
// redirect, so Google indexes one address per page instead of two.
export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (url.hostname === "meridiangray.in") {
    url.hostname = "www.meridiangray.in";
    url.protocol = "https:";
    return Response.redirect(url.toString(), 301);
  }
  return context.next();
}
