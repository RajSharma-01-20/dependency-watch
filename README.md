# Dependency Watch

**Live demo:** <https://d2td1tenyerd3u.cloudfront.net/>

Dependency Watch is an open-source dependency vulnerability checker. Give it a public GitHub repository, a local project folder, or lockfiles. It reads exact package versions, checks them against OSV's live vulnerability database, and explains what a finding means and how to update it.

It is a practical way to answer: **“Do any of the libraries pinned in this project have a known security advisory?”** It does not inspect application source code, prove exploitability, modify dependencies, or guarantee that a project is secure.

## What works

- Scan supported lockfiles throughout a public GitHub repository or a project folder selected from your device, including monorepo subfolders. You can also choose individual lockfiles.
- Parse npm `package-lock.json` / `npm-shrinkwrap.json`, pnpm `pnpm-lock.yaml`, Yarn `yarn.lock`, Python requirements / Poetry / uv / Pipenv locks, Cargo `Cargo.lock`, Go module checksums in `go.sum`, Ruby `Gemfile.lock`, PHP `composer.lock`, Gradle `gradle.lockfile` for Maven packages, Elixir `mix.lock`, Dart `pubspec.lock`, NuGet `packages.lock.json`, and Swift `Package.resolved`.
- Check exact package versions against the live OSV API; show advisory severity when supplied, CVSS score when supplied, advisory link, and fixed versions when listed.
- Explain whether a package was added directly or brought in by another package when the lockfile or nearby manifest provides that evidence. Give an ecosystem-specific update command when enough information is available.
- Search and filter results, keep real scan history in the current browser, compare repeat scans, and export JSON.
- Run scans in a terminal or CI job with the included Node.js CLI, fail builds at a chosen severity, and emit SARIF for supported code-scanning tools.

There are no preloaded findings or fictional project records. The result set comes from the supplied lockfiles and live OSV responses at scan time. Support is broad but not universal: a project must contain a supported file with exact versions, and the scanner does not inspect source code or resolve package managers itself. `go.sum` can retain checksums for versions no longer selected by the active Go build; verify a Go finding against `go list -m all`.

## Understand a finding

- **Direct** means the project lists the package itself. **Brought in by another package** means another dependency requires it.
- The scan shows the affected version, severity when OSV provides one, advisory link, source lockfile, and fixed release when listed.
- For direct dependencies, the result suggests a package-manager update step. For transitive dependencies, it suggests a command to find the parent package first. Dependency paths may show as unknown when the lockfile does not provide enough information.
- The scanner does not change project files. Review the advisory and the suggested version before updating, then regenerate and commit the lockfile.

## Run the web app

Node.js 22+ is required for the CLI; the browser app itself is static. From this directory:

```powershell
python -m http.server 8182 --bind 127.0.0.1
```

Open <http://localhost:8182>. Scanning requires internet access. The GitHub scanner finds supported lockfiles throughout a public repository and combines package versions across subfolders. To scan a private repository, a project hosted outside GitHub, or files already on your computer, choose the local project folder instead; the browser reads those files locally. Both modes skip common generated/vendor directories where applicable, and report the lockfile path for each finding. Scan limits are 50 lockfiles, 5 MB per lockfile, 25 MB total, and 5,000 unique package versions. A truncated GitHub tree stops the scan because full coverage cannot be confirmed.

## Run from terminal / CI

The CLI uses Node.js built-in modules; no npm install or third-party package is required:

```powershell
npm run scan -- .\package-lock.json
npm run scan -- .\pnpm-lock.yaml --fail-on high
npm run scan -- .\requirements.txt --fail-on moderate --sarif results.sarif
npm run scan -- .\path\to\repository --fail-on high
```

Pass a file to scan one lockfile, or a directory to discover and combine supported lockfiles recursively. The directory scan skips common generated/vendor directories and is limited to 50 lockfiles, 5 MB per lockfile, 25 MB total, and 5,000 unique package versions. Supported failure levels are `low`, `moderate`, `high`, and `critical`. A finding at or above the selected threshold exits with status 1. Input, parsing, or OSV errors exit with status 2, so a service failure cannot be reported as a clean scan.

Add `--markdown report.md` to create a readable report with lockfiles scanned, exact versions checked, skipped-entry reasons, findings, and suggested next steps. For a ready-to-copy pull-request workflow, copy [`examples/github-actions/dependency-watch.yml`](examples/github-actions/dependency-watch.yml) into `.github/workflows/dependency-watch.yml` in the project you want to scan. Change `FAIL_ON` in that file to `low`, `moderate`, `high`, or `critical`. The workflow adds the Markdown report to the pull-request run summary, saves Markdown and SARIF as a downloadable artifact, and publishes SARIF to GitHub code scanning for same-repository pull requests when that feature is available. Fork pull requests still get the readable summary and artifact; GitHub restricts SARIF upload permissions for those runs. The scanner does not need a GitHub token to check local lockfiles.

### Measure supported-file coverage

Run `npm run coverage` to check named lockfiles from a curated set of public repositories across supported ecosystems against the live OSV API. It writes [`reports/coverage-benchmark.md`](reports/coverage-benchmark.md), including the repository and branch, lockfile path, checked exact-version counts, parser skip reasons, OSV matches, and sample failures. Re-run the command to refresh the report. It downloads public files from GitHub and queries OSV; no GitHub token is needed.

This benchmark is evidence about the named sample only. It does not support a claim that the scanner covers a particular percentage or “the majority” of all GitHub repositories.

## Data and privacy

- **Local project folders and lockfiles:** read by the browser; their contents are not uploaded to an app server.
- **Public repository scans:** the browser fetches repository metadata, the file tree, discovered lockfiles, and nearby manifests from GitHub.
- **OSV:** package names and exact versions are sent to OSV for advisory matching. The CLI does the same from the machine running it.
- **History:** browser scan history is stored only in that browser's local storage. It is not a user account, cloud history, or shared audit log. Use **Clear history** to remove it.
- **Reports:** JSON and SARIF exports are generated locally by the browser or CLI.

Do not use this project to send confidential repository contents. OSV receives package identifiers and versions. Public GitHub scans also reveal the requested public repository to GitHub.

## AWS deployment

The included CloudFormation template hosts the static website on a private S3 bucket behind CloudFront with HTTPS redirect, Origin Access Control, and security headers. It does not create an API, store scans in AWS, or provide sign-in. Browser history remains local; the CLI runs wherever you invoke it. This is the current honest architecture for the implemented features.

The public demo above runs in a personal AWS account. It can go offline if its CloudFormation stack is deleted or if the AWS Free account plan expires. On a paid account, AWS charges for billable usage.

### Deploy with AWS CloudShell

CloudShell includes AWS CLI v2 and uses the AWS Console sign-in, so you do not need to install the CLI or create access keys. This also avoids IAM Identity Center setup, which is not supported in the new AWS Free account experience ([supported services](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html)). If you use that experience, first find the assigned project region in **AWS Settings → Project → Overview → Additional Info**. Launch CloudShell in that region; do not assume `us-east-1` is available. The stack and S3 bucket are created in that region, while CloudFront is global.

In CloudShell's Bash prompt, set `REGION` from the shell's current region. If it is blank, replace the example with the region shown in AWS Settings:

```bash
REGION="${AWS_REGION}"
# If REGION is empty, set it explicitly, for example:
# REGION=ap-southeast-2
printf 'Deploying in %s\n' "$REGION"
aws sts get-caller-identity --region "$REGION"
```

Clone this public repository and validate the template before creating resources:

```bash
git clone https://github.com/RajSharma-01-20/dependency-watch.git
cd dependency-watch
aws cloudformation validate-template \
  --template-body file://infrastructure/template.json \
  --region "$REGION"
```

Create or update the stack:

```bash
aws cloudformation deploy \
  --region "$REGION" \
  --stack-name dependency-watch-demo \
  --template-file infrastructure/template.json \
  --no-fail-on-empty-changeset
```

Upload the four static app files, then invalidate CloudFront so visitors receive the latest files:

```bash
BUCKET=$(aws cloudformation describe-stacks \
  --region "$REGION" \
  --stack-name dependency-watch-demo \
  --query "Stacks[0].Outputs[?OutputKey=='BucketName'].OutputValue | [0]" \
  --output text)
DIST_ID=$(aws cloudformation describe-stacks \
  --region "$REGION" \
  --stack-name dependency-watch-demo \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionId'].OutputValue | [0]" \
  --output text)
SITE_URL=$(aws cloudformation describe-stacks \
  --region "$REGION" \
  --stack-name dependency-watch-demo \
  --query "Stacks[0].Outputs[?OutputKey=='WebsiteUrl'].OutputValue | [0]" \
  --output text)

aws s3 sync . "s3://${BUCKET}/" \
  --region "$REGION" \
  --delete \
  --exclude "*" \
  --include "index.html" \
  --include "app.js" \
  --include "scanner-core.js" \
  --include "styles.css"
aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/*"
printf 'Site URL: %s\n' "$SITE_URL"
```

The first CloudFront deployment can take several minutes. To update the site later, run `git pull --ff-only` in the cloned repository, then rerun the upload and invalidation commands.

For a regular AWS account with AWS CLI v2 and an already configured profile, the PowerShell helper is also available: `scripts/deploy.ps1 -Profile <profile> -Region <region>`.

### Remove the deployment

To take the site offline, empty the S3 bucket and then delete the CloudFormation stack:

```bash
REGION="${AWS_REGION}"
BUCKET=$(aws cloudformation describe-stacks \
  --region "$REGION" \
  --stack-name dependency-watch-demo \
  --query "Stacks[0].Outputs[?OutputKey=='BucketName'].OutputValue | [0]" \
  --output text)
aws s3 rm "s3://${BUCKET}/" --recursive --region "$REGION"
aws cloudformation delete-stack --stack-name dependency-watch-demo --region "$REGION"
aws cloudformation wait stack-delete-complete --stack-name dependency-watch-demo --region "$REGION"
```

## Project checks

```powershell
npm test
npm run check
node -e "JSON.parse(require('node:fs').readFileSync('infrastructure/template.json', 'utf8'))"
```

GitHub Actions runs the parser and report tests, JavaScript syntax checks, and CloudFormation JSON validation on pushes and pull requests.

