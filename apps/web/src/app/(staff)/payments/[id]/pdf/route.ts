import { staffReceiptPdf } from "@/server/pdf/staff";

/** The payment's receipt (P-10). */
export async function GET(request: Request, { params }: RouteContext<"/payments/[id]/pdf">) {
  const { id } = await params;
  return staffReceiptPdf(request, id);
}
