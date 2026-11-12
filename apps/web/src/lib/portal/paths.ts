const ORG_CODE = /^[A-Za-z0-9_-]{1,64}$/;

/** An organization code as it may appear in a portal URL (and so in a cookie path). */
export const isOrgCode = (value: string): boolean => ORG_CODE.test(value);

export const portalPath = (orgCode: string, rest = ""): string => `/portal/${encodeURIComponent(orgCode)}${rest}`;
