#!/usr/bin/env bash
# Mission Hours (step 21): enforce the boundaries in ARCHITECTURE.md. CI runs this
# (npm run check:architecture) and fails the change if any rule is crossed.
#
# Each rule is a search over src/ (generated files excluded) for something
# that may appear only in the files the rule allows. A hit anywhere else fails,
# naming the rule, the file and the line. Comment lines are ignored, so a
# comment may mention what the code may not do.
#
# What it CAN'T catch: it reads text, not meaning. It misses a rule broken
# through an alias or a re-export (say, a module that re-exports the pg
# Client), a dynamic import with a computed name, an env binding read through
# a variable (const e = env; e.CACHE), and a tool that takes a company ID
# under a name not listed in rule 6. Code review and the tests (the
# cross-tenant suite above all) cover those; this check makes the plain,
# common slip impossible to merge by accident.
#
# Exit codes: 0 every rule holds, 1 a rule is broken, 2 the check itself
# couldn't run (missing folder or a failed search), so a broken check never
# passes silently.

set -uo pipefail

cd "$(dirname "$0")/.." || exit 2
SRC=src
if [ ! -d "$SRC" ] || [ ! -f "$SRC/index.ts" ]; then
  echo "check-architecture: $SRC/ (with index.ts) not found; run it from the step folder." >&2
  exit 2
fi
for dir in db domain tenant tools observability security resources prompts; do
  if [ ! -d "$SRC/$dir" ]; then
    echo "check-architecture: $SRC/$dir/ is missing, so its rules can't be checked. Update ARCHITECTURE.md and this script together." >&2
    exit 2
  fi
done

broken=0

# rule <number> <title> <extended regex> <allowed-path regex> [search root]
# Lists every non-comment match of the regex in .ts files under the root
# (default src/) whose path doesn't match the allowed-path regex.
rule() {
  local number="$1" title="$2" pattern="$3" allowed="$4" root="${5:-$SRC}"
  local hits status
  hits=$(grep -rnE --include='*.ts' --exclude='*.generated.ts' -- "$pattern" "$root")
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "check-architecture: the search for rule $number failed (grep exit $status)." >&2
    exit 2
  fi
  # Drop allowed files, then lines whose code part is a comment (//, /*, *).
  hits=$(printf '%s\n' "$hits" | grep -vE "^($allowed):" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|/\*|\*)' | grep -v '^$')
  if [ -n "$hits" ]; then
    echo "✗ Rule $number: $title"
    printf '%s\n' "$hits" | while IFS= read -r line; do
      file="${line%%:*}"; rest="${line#*:}"; lineno="${rest%%:*}"; code="${rest#*:}"
      echo "    $file:$lineno: $(echo "$code" | sed -E 's/^[[:space:]]+//' | cut -c1-140)"
    done
    broken=1
  else
    echo "✓ Rule $number: $title"
  fi
}

rule 1 "Only src/db/client.ts imports the Postgres driver (pg)" \
  "from ['\"]pg['\"]|import\(['\"]pg['\"]\)|require\(['\"]pg['\"]\)" \
  "src/db/client\.ts"

rule 2 "Only src/db/client.ts opens a transaction or sets the tenant (BEGIN, SET LOCAL, set_config)" \
  "['\"\`](BEGIN|COMMIT|ROLLBACK)\b|SET LOCAL|set_config\(" \
  "src/db/client\.ts"

rule 3 "Only src/db/ and src/tenant/ reach the Hyperdrive binding" \
  "\bHYPERDRIVE(_ENTERPRISE)?\b" \
  "src/db/[^:]+|src/tenant/[^:]+"

rule 4 "Only src/tenant/cache.ts touches the KV namespace (keys come from the tenant helpers)" \
  "env\.CACHE\b" \
  "src/tenant/cache\.ts"

rule 5 "Only src/observability/log.ts writes to the console (redaction happens there)" \
  "\bconsole\.(log|info|warn|error|debug|trace)\(" \
  "src/observability/log\.ts"

rule 6 "No tool input takes a company or user ID (the tenant comes from the token)" \
  "\b(orgId|org_id|userId|user_id|companyId|company_id|tenantId|tenant_id)\??[[:space:]]*:[[:space:]]*z\." \
  "^$" "$SRC/tools"

rule 7 "Secrets are read only by src/auth/, src/security/confirm.ts and src/observability/log.ts" \
  "\b(BETTER_AUTH_SECRET|CONFIRM_SECRET)\b" \
  "src/auth/[^:]+|src/security/confirm\.ts|src/observability/log\.ts"

# Mission Hours' own rules.

rule 8 "Business SQL lives in src/domain/ (tools, resources, prompts, skills and widgets hold none)" \
  "\b(SELECT|INSERT INTO|DELETE FROM)\b|\bUPDATE [a-z_]+ SET\b" \
  "src/domain/[^:]+|src/db/[^:]+|src/auth/[^:]+|src/tenant/[^:]+"

rule 9 "The student tables (aggregates only) are read only where small groups are suppressed" \
  "\b(class_enrolment|program_reach|demographic_counts)\b" \
  "src/domain/(programs|demographics|brief|explore)\.ts"

rule 10 "The one write: only src/domain/unanswered.ts inserts, and only note_unanswered opens a write transaction" \
  "INSERT INTO|write:[[:space:]]*true" \
  "src/domain/unanswered\.ts|src/tools/note-unanswered\.ts|src/db/client\.ts"

if [ "$broken" -ne 0 ]; then
  echo
  echo "Architecture check failed. Move the code behind the module the rule names, or, if the rule itself is wrong, change ARCHITECTURE.md and this script in a separate, reviewed change."
  exit 1
fi
echo
echo "Architecture check passed: 10 rules hold."
