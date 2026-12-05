param(
  [string]$Region = "us-east-1",
  [string]$StackName = "dependency-watch-demo",
  [string]$Profile = ""
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command aws -ErrorAction SilentlyContinue)) {
  throw "AWS CLI was not found. Install AWS CLI v2, configure an AWS profile, then run this script again."
}
if ($Profile) { $env:AWS_PROFILE = $Profile }

$projectRoot = Split-Path -Parent $PSScriptRoot
$templatePath = Join-Path $projectRoot "infrastructure\template.json"

$accountId = (& aws sts get-caller-identity --query Account --output text --region $Region | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or -not $accountId) { throw "AWS credentials could not be verified. Configure a profile with AWS access first." }
Write-Host "Deploying Dependency Watch to AWS account $accountId in $Region."

& aws cloudformation deploy --region $Region --stack-name $StackName --template-file $templatePath --no-fail-on-empty-changeset
if ($LASTEXITCODE -ne 0) { throw "CloudFormation deployment failed." }

$outputJson = & aws cloudformation describe-stacks --region $Region --stack-name $StackName --query "Stacks[0].Outputs" --output json
if ($LASTEXITCODE -ne 0) { throw "Could not read CloudFormation stack outputs." }
$outputs = $outputJson | ConvertFrom-Json
$bucketName = ($outputs | Where-Object OutputKey -eq "BucketName").OutputValue
$distributionId = ($outputs | Where-Object OutputKey -eq "DistributionId").OutputValue
$websiteUrl = ($outputs | Where-Object OutputKey -eq "WebsiteUrl").OutputValue
if (-not $bucketName -or -not $distributionId -or -not $websiteUrl) { throw "CloudFormation did not return the expected deployment outputs." }

& aws s3 sync $projectRoot "s3://$bucketName/" --delete --exclude "*" --include "index.html" --include "app.js" --include "scanner-core.js" --include "styles.css"
if ($LASTEXITCODE -ne 0) { throw "Uploading the static site failed." }

& aws cloudfront create-invalidation --distribution-id $distributionId --paths "/*" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "CloudFront cache invalidation failed." }

Write-Host "Site URL: $websiteUrl"
Write-Host "CloudFront is deploying globally. The first request may take a few minutes to become available."
