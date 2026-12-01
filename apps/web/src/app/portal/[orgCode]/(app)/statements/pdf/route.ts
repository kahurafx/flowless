import { portalStatementPdf } from "@/server/pdf/portal";

export async function GET(request: Request, { params }: RouteContext<"/portal/[orgCode]/statements/pdf">) {
  const { orgCode } = await params;
  return portalStatementPdf(request, orgCode);
}
