/** The "search by" choices of the accounts and customers lists (the `by` URL parameter, C-01, C-02). */
export const SEARCH_BY = ["account", "name", "phone", "id"] as const;
export type SearchBy = (typeof SEARCH_BY)[number];

export const SEARCH_BY_OPTIONS: readonly { value: SearchBy; label: string }[] = [
  { value: "account", label: "Account number" },
  { value: "name", label: "Name" },
  { value: "phone", label: "Phone" },
  { value: "id", label: "ID number" },
];

/** The `by` URL parameter, or undefined when absent or not one of the choices. */
export const searchByFrom = (value: string | string[] | undefined): SearchBy | undefined => SEARCH_BY.find((b) => b === value);
