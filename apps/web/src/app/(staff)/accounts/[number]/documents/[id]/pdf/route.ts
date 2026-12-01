import { staffDocumentPdf } from "@/server/pdf/staff";

export async function GET(request: Request, { params }: RouteContext<"/accounts/[number]/documents/[id]/pdf">) {
  const { number, id } = await params;
  return staffDocumentPdf(request, number, id);
}
