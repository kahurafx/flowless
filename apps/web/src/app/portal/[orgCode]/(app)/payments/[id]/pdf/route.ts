import { portalReceiptPdf } from "@/server/pdf/portal";

/** The payment's receipt (P-10). */
export async function GET(request: Request, { params }: RouteContext<"/portal/[orgCode]/payments/[id]/pdf">) {
  const { orgCode, id } = await params;
  return portalReceiptPdf(request, orgCode, id);
}
