"use client";

import { ADMIN_ROLES, mayManageRole, ROLES, type Permission, type RoleKey } from "@flowless/shared-types";
import { UserPlusIcon } from "lucide-react";
import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { FieldSelect } from "@/components/field-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { TeamMember } from "@/data/team";
import { roleLabel } from "@/lib/permission-labels";
import { addStaffAction, setRoleAction } from "./actions";

/** The signed-in administrator, as far as these controls need to know them. */
export interface Me {
  userId: string;
  role: string;
  permissions: readonly Permission[];
  /** Staff accounts are managed only by members who cover the whole organization. */
  coversAll: boolean;
}

/** The roles `me` may give (K-03). Wayfinding only: the procedure enforces it. */
const rolesFor = (me: Me) =>
  ROLES.filter((r) => mayManageRole(me.role, me.permissions, r)).map((r) => ({ value: r, label: roleLabel[r] }));

const administers = (role: RoleKey | "") => role !== "" && ADMIN_ROLES.includes(role);

function Field({ id, label, hint, ...input }: React.ComponentProps<typeof Input> & { id: string; label: string; hint?: string }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} required {...input} />
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

const EMPTY = { name: "", username: "", password: "", role: "" as RoleKey | "", email: "" };

/** Creates an account directly: no invitation or email is sent. */
export function AddStaff({ me }: { me: Me }) {
  const [form, setForm] = useState(EMPTY);
  const set = (key: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  if (!me.coversAll) {
    return (
      <p className="mb-3 text-sm text-muted-foreground">
        Only someone who covers the whole organization can add staff or change roles.
      </p>
    );
  }
  return (
    <div className="mb-3 flex justify-end">
      <ActionDialog
        label="Add staff user"
        icon={<UserPlusIcon />}
        variant="default"
        title="Add staff user"
        description="You create the account. Nothing is sent to them, so give them the sign-in details yourself."
        submitLabel="Create account"
        success="Account created"
        canSubmit={form.role !== ""}
        onOpen={() => setForm(EMPTY)}
        onSubmit={() =>
          addStaffAction({
            name: form.name,
            username: form.username,
            password: form.password,
            role: form.role as RoleKey,
            email: administers(form.role) ? form.email.trim() : undefined,
          })
        }
      >
        <Field id="staff-name" label="Name" value={form.name} onChange={set("name")} maxLength={100} autoComplete="off" />
        <div className="grid gap-1.5">
          <Label htmlFor="staff-role">Role</Label>
          <FieldSelect
            id="staff-role"
            value={form.role}
            onChange={(role) => setForm((f) => ({ ...f, role: role as RoleKey }))}
            options={rolesFor(me)}
            placeholder="Choose a role"
          />
        </div>
        <Field
          id="staff-username"
          label="Username"
          hint="Letters, digits, dots, dashes or underscores. Staff sign in with it and the organization code."
          value={form.username}
          onChange={set("username")}
          minLength={2}
          maxLength={32}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
        />
        {administers(form.role) && (
          <Field
            id="staff-email"
            label="Email"
            type="email"
            hint="Owners and administrators sign in with their email."
            value={form.email}
            onChange={set("email")}
            autoComplete="off"
          />
        )}
        <Field
          id="staff-password"
          label="Temporary password"
          type="password"
          hint="At least 10 characters."
          value={form.password}
          onChange={set("password")}
          minLength={10}
          maxLength={128}
          autoComplete="new-password"
        />
      </ActionDialog>
    </div>
  );
}

/** The member's role, with a dialog to change it where `me` may. */
export function RoleSection({ member, me }: { member: TeamMember; me: Me }) {
  const current = member.roles[0] ?? "";
  const [role, setRole] = useState<RoleKey | "">(current);
  const [email, setEmail] = useState("");
  const needsEmail = administers(role) && !member.hasEmail;

  const refusal =
    member.userId === me.userId
      ? "You cannot change your own role."
      : !me.coversAll || !member.roles.every((r) => mayManageRole(me.role, me.permissions, r))
        ? "You cannot change this role."
        : null;

  return (
    <fieldset className="border-b py-3">
      <legend className="label-caps pt-3 text-muted-foreground">Role</legend>
      <div className="mt-2 flex items-center justify-between gap-3 px-1 text-sm">
        <span>{member.roles.map((r) => roleLabel[r]).join(", ") || "No role"}</span>
        {refusal ? (
          <span className="text-xs text-muted-foreground">{refusal}</span>
        ) : (
          <ActionDialog
            label="Change role"
            title={`Change ${member.name}'s role`}
            description="It applies on their next request. Extra permissions and coverage stay as they are."
            submitLabel="Change role"
            success="Role changed"
            canSubmit={role !== "" && role !== current}
            onOpen={() => {
              setRole(current);
              setEmail("");
            }}
            onSubmit={() => setRoleAction(member.userId, role as RoleKey, needsEmail ? email.trim() : undefined)}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="member-role">Role</Label>
              <FieldSelect
                id="member-role"
                value={role}
                onChange={(value) => setRole(value as RoleKey)}
                options={rolesFor(me)}
                placeholder="Choose a role"
              />
            </div>
            {needsEmail && (
              <Field
                id="member-email"
                label="Email"
                type="email"
                hint="Owners and administrators sign in with their email."
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="off"
              />
            )}
            {administers(current) && !administers(role) && role !== "" && (
              <p className="text-xs text-muted-foreground">They will sign in with their username instead of their email.</p>
            )}
          </ActionDialog>
        )}
      </div>
    </fieldset>
  );
}
