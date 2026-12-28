# Secrets & Leak Review Pattern Catalog

Comprehensive catalog of sensitive patterns, file types, and suppression pragmas for `sdw-security-checks`.

## Pattern Catalog

### API Keys & Credentials

| Pattern | Description | Default Severity |
|---------|-------------|------------------|
| `\bAKIA[0-9A-Z]{16}\b` | AWS Access Key ID | HIGH |
| `\b(gh[ps]_[a-zA-Z0-9]{36,}\|github_pat_[a-zA-Z0-9]{36,})\b` | GitHub Personal Access Token (classic or fine-grained) | HIGH |
| `\bxox[bpras]-[0-9a-zA-Z-]{24,}\b` | Slack bot/user/app token | HIGH |
| `\bsk-[a-zA-Z0-9]{32,}\b` | OpenAI / Stripe secret key | HIGH |
| `-----BEGIN (RSA \|EC \|DSA \|OPENSSH \|PGP )?PRIVATE KEY-----` | Cryptographic private key block | HIGH |
| `(postgresql\|mysql\|mongodb(\+srv)?\|redis\|jdbc)://[^:\s]+:[^@\s]+@` | Database URI containing embedded password | HIGH |
| `Bearer\s+[A-Za-z0-9\-._~+/]{40,}` | Generic Authorization Bearer token | MEDIUM |
| `\bnpm_[A-Za-z0-9]{36}\b` | npm automation token | HIGH |
| `\bpypi-[A-Za-z0-9_-]{16,}\b` | PyPI API token | HIGH |
| `\bAIza[0-9A-Za-z\-_]{35}\b` | Google API key | HIGH |
| `\bya29\.[0-9A-Za-z\-_]{10,}\b` | Google OAuth token | HIGH |
| `\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b` | JWT token | HIGH |
| `(api[_-]?key\|secret\|token\|password)\s*[:=]\s*['"][^'"]{8,}['"]` | Generic credential assignment | MEDIUM |

### Developer-Machine Details

| Pattern | Description | Default Severity |
|---------|-------------|------------------|
| `/(home\|Users)/<user>/` and `[A-Za-z]:\\Users\\<user>\\` | Absolute home path (POSIX or Windows) | HIGH |
| `\b(10\.\|172\.(1[6-9]\|2\d\|3[01])\.\|192\.168\.)\d{1,3}\.\d{1,3}\b` | RFC 1918 private IP address | MEDIUM (HIGH on public repos) |
| `\b([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b` | MAC address | MEDIUM (HIGH on public repos) |
| `hostname\s*[:=]\s*\S+` | Hostname assignment | MEDIUM (HIGH on public repos) |
| `username\s*[:=]\s*\S+`, `os.userInfo()`, `$USER`, `%USERNAME%` | OS username reference | MEDIUM (HIGH on public repos) | <!-- pragma: allowlist secret -->
| `user.(name\|email)` assignments / `git config user.*` | Local git identity | MEDIUM (HIGH on public repos) |

### Sensitive File Types

| File Pattern | Description | Default Severity |
|--------------|-------------|------------------|
| `\.env$` | Root or nested `.env` file | HIGH |
| `\.env\.(?!example$)[^/\\]+$` | Specific environment secrets (e.g. `.env.production`) | HIGH |
| `\.pfx$\|\.p12$` | PKCS#12 certificate and key bundles | HIGH |
| `secrets\.ya?ml$` | Structured credentials / secrets file | HIGH |
| `credentials\.(json\|toml)$` | Cloud or service credential manifests | HIGH |
| `id_(rsa\|ecdsa\|ed25519)$` | SSH private keys | HIGH |
| `\.(pem\|key)$` | Standalone certificates or keys | MEDIUM |
| `\.npmrc$` | npm credentials file | HIGH |
| `\.netrc$` | Netrc credentials file | HIGH |
| `\.pypirc$` | PyPI credentials file | HIGH |
| `kubeconfig$`, `.kube/config` | Kubernetes client configuration | HIGH |
| `\.tfstate(\.backup)?$` | Terraform state | HIGH |
| `service[-_]?account.*\.json$` | Cloud service-account credentials | HIGH |
| `.aws/credentials`, `.azure/.*credentials` | Cloud CLI credential stores | HIGH |

### PII Patterns

| Pattern | Description | Default Severity |
|---------|-------------|------------------|
| `\d{3}\.?\d{3}\.?\d{3}-?\d{2}` | CPF (Brazilian Taxpayer ID) | MEDIUM (HIGH on public repos) |
| `\d{2}\.?\d{3}\.?\d{3}/?\d{4}-?\d{2}` | CNPJ (Brazilian Company ID) | MEDIUM (HIGH on public repos) |
| `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}` | Email Address | MEDIUM (HIGH on public repos) |
| `\+?\d{1,3}[\s.-]?\(?\d{2,3}\)?[\s.-]?\d{4,5}[\s.-]?\d{4}` | Phone Number | MEDIUM (HIGH on public repos) |
| `\b(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)\d{1,3}\.\d{1,3}\b` | RFC 1918 Private IP Address | MEDIUM (HIGH on public repos) |
| `\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b` | Credit Card Number (Luhn-validated) | HIGH |

Findings expose only file, line, type, and severity. Raw secret, email, home-path, IP, MAC, and card values are redacted from every report, log, state artifact, and generated PR body via the shared `redactText` helper. Existing committed artifacts with absolute paths are reported by project scans but are never rewritten automatically; remediate them by untracking or editing the artifacts in a dedicated change (history rewrite stays a human-owned decision).

Scan modes: worktree, `--staged`, branch range (`--base/--head` or `--range`), commit metadata (`--metadata`: message, author, committer), branch name (`--branch-name`), and PR metadata (`--pr-title`, `--pr-body`). Public-repo policy: `--visibility public` (or provider-reported public visibility in `sdw-ship-pr`) upgrades machine/PII MEDIUM findings to HIGH.

## .gitignore Advisories

Repositories should ignore sensitive files to prevent accidental staging:

```gitignore
# Secrets and environment files
.env
.env.*
!.env.example
*.pem
*.key
*.pfx
*.p12
secrets.yml
secrets.yaml
credentials.json
credentials.toml
.aws/
config/credentials
```

## False-Positive Suppression

When a secret-like string is required for tests or documentation, suppress the detection by appending the pragma anywhere on the line:

```javascript
const MOCK_API_KEY = "sk-0123456789abcdef0123456789abcdef"; // pragma: allowlist secret
```

The scanner checks for `allowlist secret` (case-insensitive) and ignores matching lines. Lines matching standard test strings (e.g. containing `EXAMPLE`, `[REDACTED]`, or AWS doc test keys) are also excluded.
