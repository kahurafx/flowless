import { staffStatementPdf } from "@/server/pdf/staff";

export async function GET(request: Request, { params }: RouteContext<"/accounts/[number]/statement/pdf">) {
  const { number } = await params;
  return staffStatementPdf(request, number);
}
