import { portalBillPdf } from "@/server/pdf/portal";

export async function GET(request: Request, { params }: RouteContext<"/portal/[orgCode]/bills/[id]/pdf">) {
  const { orgCode, id } = await params;
  return portalBillPdf(request, orgCode, id);
}
