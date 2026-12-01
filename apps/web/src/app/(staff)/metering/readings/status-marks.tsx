import { Badge } from "@/components/ui/badge";

/** The standing of a reading (M-02, M-05, M-07): superseded or voided, cleared or waiting, and a confirmed rollover. */
export function ReadingStatusMarks({ reading: r }: { reading: { status: string; cleared: boolean; rolloverConfirmed: boolean } }) {
  return (
    <>
      {r.status !== "valid" ? <Badge variant="outline">{r.status}</Badge> : r.cleared ? <Badge variant="success">Cleared</Badge> : <Badge variant="warning">Needs review</Badge>}
      {r.rolloverConfirmed && (
        <Badge variant="info" className="ml-1">
          Rollover
        </Badge>
      )}
    </>
  );
}
