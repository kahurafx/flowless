-- Custom: N-07 template history is append-only; the app role may insert and select only.
REVOKE UPDATE, DELETE, TRUNCATE ON "communications"."template_version" FROM "flowless_app";
