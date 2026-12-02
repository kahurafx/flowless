/** What a connection survey job starts with, taken from the application it is raised for (C-05, W-01). */
export interface SurveyApplication {
  customerName: string | null;
  notes: string | null;
  address: string | null;
  location: { lat: number; lng: number } | null;
  schemeId: string | null;
  zoneId: string | null;
  dmaId: string | null;
}

export function surveyPrefill(application: SurveyApplication) {
  return {
    title: `Connection survey: ${application.customerName ?? "new customer"}`,
    description: application.notes ?? "",
    lat: application.location ? String(application.location.lat) : "",
    lng: application.location ? String(application.location.lng) : "",
    locationNote: application.address,
    // The narrowest place the enquiry names; the survey job's area is required, so the office need not retype it.
    areaId: application.dmaId ?? application.zoneId ?? application.schemeId ?? "",
  };
}
