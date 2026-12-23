-- 0211_a_service_token_carries_several_roles.sql
--
-- A SERVICE-TOKEN TENANT MAY HOLD MORE THAN ONE ERP ROLE (docs/ADR-0021 §9).
--
-- WHAT WAS BROKEN. 0014 gave a service-token tenant exactly one ERP role, and the minter refused
-- a second on the stated ground that "the ERP reads only the first space-separated scope as the
-- role". That was true when written and stopped being true at CrossEngin's ADR-0369: the ERP now
-- reads the whole `scope` claim, the first entry as the primary role and the rest as secondary
-- roles (`principalRolesFromScopes`). The one-role rule then had a consequence nobody had
-- measured, which the re-run of the service-token gate found: no ERP role but `erp_admin` grants
-- both what the CRM's sync reads (Warehouse, Item, Contact) and what its outbox writes
-- (StockMovement as warehouse_clerk, LeaveRequest as hr_manager, Expense as erp_accountant). A
-- service-token tenant could therefore never carry the CRM's own writes without the one role the
-- CRM refuses to act as. The agent-key path never had this problem, because an ERP agent holds a
-- primary role and secondary roles.
--
-- WHAT THIS ADDS. `erp_secondary_roles`, minted after `erp_role` into the token's `scope`. Empty
-- by default, so every existing row means what it meant. A row on the agent key keeps it empty:
-- an agent's roles live in the ERP, set by the ERP administrator, and a column here claiming more
-- would be a second answer to a question only the ERP can answer (0077's reasoning, one column
-- over). At most eight, each a role name in 0014's shape. Refusing `erp_admin` stays at mint time
-- and now covers every role in the list, for 0077's reason: a CHECK would also block disabling a
-- row that holds one.

ALTER TABLE crm.erp_service_principal
  ADD COLUMN erp_secondary_roles text[] NOT NULL DEFAULT '{}';

ALTER TABLE crm.erp_service_principal
  ADD CONSTRAINT erp_service_principal_secondary_roles_shape CHECK (
    cardinality(erp_secondary_roles) <= 8
    -- Joined with '|' and a NULL element as '*': an empty, NULL, spaced or malformed element
    -- breaks the pattern (a space cannot pass for a separator), and an empty array skips it.
    AND (cardinality(erp_secondary_roles) = 0
         OR array_to_string(erp_secondary_roles, '|', '*') ~ '^[a-z][a-z0-9_]{0,62}(\|[a-z][a-z0-9_]{0,62})*$')
    AND (credential = 'service_token' OR cardinality(erp_secondary_roles) = 0)
  );

COMMENT ON COLUMN crm.erp_service_principal.erp_secondary_roles IS
  'Further ERP roles a service-token tenant''s token carries after erp_role, read by the ERP as secondary roles (CrossEngin ADR-0369). Empty on an agent-key row. See docs/ADR-0021.';
