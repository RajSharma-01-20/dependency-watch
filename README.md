# Dependency Watch

Dependency Watch is an open-source dependency vulnerability checker. A developer gives it a public GitHub repository or a dependency lockfile; it reads the exact package versions, checks those versions against OSV's live vulnerability database, and shows matching advisories and available fixes.

It is a practical way to answer: **“Do any of the libraries pinned in this project have a known security advisory?”** It does not inspect application source code, prove exploitability, modify dependencies, or guarantee that a project is secure.

## What works

- Scan supported lockfiles throughout a public GitHub repository, including files in monorepo subfolders, or upload one lockfile from your computer.
- Parse npm `package-lock.json` / `npm-shrinkwrap.json`, pnpm `pnpm-lock.yaml`, Yarn `yarn.lock`, pinned Python `requirements.txt` / `requirements.lock`, Poetry `poetry.lock`, and uv `uv.lock`.
- Check exact package versions against the live OSV API; show advisory severity when supplied, CVSS score when supplied, advisory link, and fixed versions when listed.
- Show direct/transitive and development/production context when the lockfile or manifest provides enough evidence; otherwise explicitly show “unknown.”
- Search and filter results, keep real scan history in the current browser, compare repeat scans, and export JSON.
- Run scans in a terminal or CI job with the included Node.js CLI, fail builds at a chosen severity, and emit SARIF for supported code-scanning tools.

There are no preloaded findings or fictional project records. The result set comes from the supplied lockfile and the live OSV response at scan time.

## Run the web app

Node.js 22+ is required for the CLI; the browser app itself is static. From this directory:

```powershell
python -m http.server 8182 --bind 127.0.0.1
```

Open <http://localhost:8182>. Scanning requires internet access. The GitHub scanner finds supported lockfiles throughout the repository, skips common generated/vendor directories, and combines their package versions into one scan. It stops if GitHub truncates the repository tree, if more than 50 lockfiles are found, if a lockfile is larger than 5 MB, if the lockfiles exceed 25 MB total, or if more than 1,000 unique package versions are found. It reports which lockfile path each advisory came from. Private repositories are not supported.

## Run from terminal / CI

The CLI uses Node.js built-in modules; no npm install or third-party package is required:

```powershell
npm run scan -- .\package-lock.json
npm run scan -- .\pnpm-lock.yaml --fail-on high
npm run scan -- .\requirements.txt --fail-on moderate --sarif results.sarif
npm run scan -- .\path\to\repository --fail-on high
```

Pass a file to scan one lockfile, or a directory to discover and combine supported lockfiles recursively. The directory scan skips common generated/vendor directories and is limited to 50 lockfiles, 5 MB per lockfile, and 1,000 unique package versions. Supported failure levels are `low`, `moderate`, `high`, and `critical`. A finding at or above the selected threshold exits with status 1. Input, parsing, or OSV errors exit with status 2, so a service failure cannot be reported as a clean scan.

To upload the output in GitHub Actions, grant the workflow the permissions required by GitHub code scanning, then use the official `github/codeql-action/upload-sarif` action with `results.sarif`. The scanner does not need a GitHub token to check local lockfiles.

## Data and privacy

- **Uploaded lockfiles:** read by the browser; their contents are not uploaded to an app server.
- **Public repository scans:** the browser fetches repository metadata, the file tree, the discovered lockfiles, and nearby `package.json` manifests from GitHub.
- **OSV:** package names and exact versions are sent to OSV for advisory matching. The CLI does the same from the machine running it.
- **History:** browser scan history is stored only in that browser's local storage. It is not a user account, cloud history, or shared audit log. Use **Clear history** to remove it.
- **Reports:** JSON and SARIF exports are generated locally by the browser or CLI.

Do not use this project to send confidential repository contents. OSV receives package identifiers and versions. Public GitHub scans also reveal the requested public repository to GitHub.

## AWS deployment

The included CloudFormation template hosts the static website on a private S3 bucket behind CloudFront with HTTPS redirect, Origin Access Control, and security headers. It does not create an API, store scans in AWS, or provide sign-in. Browser history remains local; the CLI runs wherever you invoke it. This is the current honest architecture for the implemented features.

Deployment requires AWS CLI v2 and an AWS profile with permissions to create/update CloudFormation, S3, and CloudFront resources. CloudFront and related AWS resources may incur charges. Review current AWS pricing before creating the stack.

1. Install [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html).
2. Configure an IAM Identity Center profile with `aws configure sso`, then sign in using `aws sso login --profile <profile-name>`.
3. Run from this directory:

   ```powershell
   .\scripts\deploy.ps1 -Profile <profile-name> -Region us-east-1
   ```

The script verifies the active AWS identity, creates or updates the stack, uploads only the static app files, invalidates CloudFront, and prints the HTTPS URL. The first distribution deployment can take several minutes. **No AWS deployment has been performed by this repository setup.**

To remove the deployment, first empty the S3 bucket whose name is in the stack outputs, then delete the CloudFormation stack:

```powershell
$bucket = aws cloudformation describe-stacks --stack-name dependency-watch-demo --region us-east-1 --query "Stacks[0].Outputs[?OutputKey=='BucketName'].OutputValue | [0]" --output text
aws s3 rm "s3://$bucket/" --recursive
aws cloudformation delete-stack --stack-name dependency-watch-demo --region us-east-1
```

## Project checks

```powershell
npm test
npm run check
node -e "JSON.parse(require('node:fs').readFileSync('infrastructure/template.json', 'utf8'))"
```

GitHub Actions runs the parser and report tests, JavaScript syntax checks, and CloudFormation JSON validation on pushes and pull requests.

