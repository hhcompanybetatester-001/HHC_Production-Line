$ErrorActionPreference='Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
$target=Join-Path $env:TEMP ('hhc-central-uat-'+[guid]::NewGuid().ToString())
$builder='review-build-uat@hhc-video-review-uat.iam.gserviceaccount.com'
$img="asia-southeast1-docker.pkg.dev/hhc-video-review-uat/hhc-review-uat/central:uat-$(Get-Date -Format yyyyMMddHHmmss)"
if(!(Test-Path -LiteralPath $target)){
foreach($d in 'tools','public','public/assets/fonts'){New-Item -Path (Join-Path $target $d) -ItemType Directory -Force | Out-Null}
}
foreach($name in 'review-api.mjs','workflow-api.mjs','review-media-agent-store.mjs','synthetic-local-context.mjs','sync-notifications.mjs','review-media-protocol.mjs'){Copy-Item -LiteralPath $name -Destination $target}
foreach($name in 'review-central-cloud.mjs','review-cloud-client.mjs','review-media-agent.mjs','review-preview.mjs','review-drive.mjs'){Copy-Item -LiteralPath "tools/$name" -Destination "$target/tools"}
foreach($name in 'review.html','review.css','review.js','api.js','tokens.css','auto-refresh.js','review-model.js','review-annotations.js'){Copy-Item -LiteralPath "public/$name" -Destination "$target/public"}
Copy-Item -Path tools/central-uat/* -Destination "$target/public"
New-Item -Path "$target/public/assets/fonts" -ItemType Directory -Force | Out-Null
Copy-Item -Path ../AdminConsole/public/assets/fonts/*.woff2 -Destination "$target/public/assets/fonts"
Copy-Item -LiteralPath ../AdminConsole/public/styles.css -Destination "$target/public/admin.css"
'export {reviewerPanel} from "../AdminConsole/src/client/reviewer-panel.ts";export {guestPanel} from "../AdminConsole/src/client/guest-panel.ts";' | & ../AdminConsole/node_modules/.bin/esbuild.cmd --bundle --format=esm --platform=browser --target=es2022 --outfile="$target/public/admin-panel.js" --sourcefile=panel.ts --loader=ts
if($LASTEXITCODE){throw 'panel'}
$cfg=@{steps=@(@{name='gcr.io/cloud-builders/docker';args=@('build','-t',$img,'.')});images=@($img);options=@{logging='CLOUD_LOGGING_ONLY'};timeout='750s';serviceAccount="projects/hhc-video-review-uat/serviceAccounts/$builder"}
$cfg | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath "$target/cloudbuild.json" -Encoding ascii
@'
FROM node:24-bookworm-slim
WORKDIR /opt/uat
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg && rm -rf /var/lib/apt/lists/*
COPY . .
ENV APP_ENV=UAT
USER node
RUN node --input-type=module -e "import './workflow-api.mjs';import './review-api.mjs';import './tools/review-media-agent.mjs'"
ENTRYPOINT ["node","tools/review-central-cloud.mjs"]
'@ | Set-Content -LiteralPath "$target/Dockerfile" -Encoding ascii
node --check "$target/tools/review-central-cloud.mjs"
if($LASTEXITCODE){throw 'syntax'}
if((Get-ChildItem -LiteralPath $target -Recurse -File | Select-String -Pattern 'BEGIN (RSA )?PRIVATE KEY|eyJhbGciOi|AIza[A-Za-z0-9_-]{33}' -List)){throw 'check bundle'}

Write-Output $target
} finally {Pop-Location}
