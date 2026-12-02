"use client";

import { PlugZapIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { raiseReconnectionAction, recordReconnectionAction } from "./actions";

/**
 * D-03: reconnect an account once its arrears are paid or a commitment is in good standing (the procedure checks).
 * A field job needs Work Orders; recording it as done by the office needs `accounts:change_status`.
 */
export function ReconnectDialog({ canRaise, canRecord, accountNumber = "" }: { canRaise: boolean; canRecord: boolean; accountNumber?: string }) {
  const [mode, setMode] = useState(canRaise ? "job" : "office");
  const [account, setAccount] = useState(accountNumber);
  const [text, setText] = useState("");
  const [id, setId] = useState("");
  const [dial, setDial] = useState("");
  const options = [...(canRaise ? [{ value: "job", label: "Raise a field job" }] : []), ...(canRecord ? [{ value: "office", label: "Record it as done by the office" }] : [])];
  if (options.length === 0) return null;
  return (
    <ActionDialog
      label="Reconnect an account"
      icon={<PlugZapIcon />}
      title="Reconnect an account"
      description="Allowed once the overdue arrears are paid or a commitment is in good standing. A reconnection fee is charged only if it is switched on in the Collections settings."
      submitLabel={mode === "job" ? "Raise reconnection job" : "Record reconnection"}
      success={mode === "job" ? "Reconnection job raised" : "Reconnection recorded"}
      canSubmit={account.trim() !== "" && (mode === "job" || text.trim() !== "")}
      onOpen={() => {
        setId(crypto.randomUUID());
        setAccount(accountNumber);
        setText("");
        setDial("");
        setMode(canRaise ? "job" : "office");
      }}
      onSubmit={() => (mode === "job" ? raiseReconnectionAction({ accountNumber: account, note: text }) : recordReconnectionAction({ accountNumber: account, reason: text, id, dial }))}
    >
      <div className="grid gap-2">
        <Label htmlFor="rc-account">Account number</Label>
        <Input id="rc-account" value={account} onChange={(e) => setAccount(e.target.value)} className="max-w-56" autoComplete="off" />
      </div>
      {options.length > 1 && (
        <div className="grid gap-2">
          <Label htmlFor="rc-mode">How</Label>
          <FieldSelect id="rc-mode" value={mode} onChange={setMode} options={options} placeholder="Choose" />
        </div>
      )}
      <div className="grid gap-2">
        <Label htmlFor="rc-text">{mode === "job" ? "Note for the crew (optional)" : "Why the office is recording it"}</Label>
        <Textarea id="rc-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={500} rows={3} />
      </div>
      {mode === "office" && (
        <div className="grid gap-2">
          <Label htmlFor="rc-dial">Dial found (metered accounts)</Label>
          <Input id="rc-dial" value={dial} onChange={(e) => setDial(e.target.value)} inputMode="numeric" className="max-w-40" autoComplete="off" />
          <span className="text-xs text-muted-foreground">Compared with the final dial; a different dial opens a suspected illegal consumption case. Optional.</span>
        </div>
      )}
    </ActionDialog>
  );
}
