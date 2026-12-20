# Prepare a fresh, private build context only. No network, credentials or deployment.
$ErrorActionPreference='Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
$target=Join-Path $env:TEMP ('hhc-pl-uat-'+[guid]::NewGuid().ToString())
$builder='review-build-uat@hhc-video-review-uat.iam.gserviceaccount.com'
$img="asia-southeast1-docker.pkg.dev/hhc-video-review-uat/hhc-review-uat/portal:uat-$(Get-Date -Format yyyyMMddHHmmss)"
if(!(Test-Path -LiteralPath $target)){
foreach($d in 'tools','public','tests/helpers','supabase/migrations'){New-Item -Path (Join-Path $target $d) -ItemType Directory -Force | Out-Null}
}
Copy-Item -Path .\*.mjs -Destination $target
Copy-Item -Path .\supabase\migrations\*.sql -Destination "$target/supabase/migrations"
Copy-Item -LiteralPath tests/helpers/project-workflow-fixture.mjs -Destination "$target/tests/helpers"
Copy-Item -LiteralPath '../AdminConsole/supabase/migrations/20261218123400_pl_draft_reviewers.sql' -Destination "$target/tools/admin.sql"
foreach($name in 'review-cloud-portal.mjs','review-cloud-client.mjs','review-media-agent.mjs','review-uat-schema.sql','review-guest.mjs','review-preview.mjs','review-drive.mjs'){Copy-Item -LiteralPath "tools/$name" -Destination "$target/tools"}
foreach($name in 'review.html','review.css','review.js','api.js','tokens.css','auto-refresh.js','review-model.js','review-annotations.js'){Copy-Item -LiteralPath "public/$name" -Destination "$target/public"}
Copy-Item -Path tools/portal-uat/* -Destination "$target/public"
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
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
ENV APP_ENV=UAT
USER node
RUN node --input-type=module -e "import './worker.mjs';import './tools/review-media-agent.mjs';import './tests/helpers/project-workflow-fixture.mjs'"
ENTRYPOINT ["node","tools/review-cloud-portal.mjs"]
'@ | Set-Content -LiteralPath "$target/Dockerfile" -Encoding ascii
$pkg=@{name='private-uat';version='1.0.0';private=$true;type='module';dependencies=@{'@electric-sql/pglite'='0.5.16'}}
$pkg | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$target/package.json" -Encoding ascii
$dep=(node -e "console.log(JSON.stringify(require('./package-lock.json').packages['node_modules/@electric-sql/pglite']))" | ConvertFrom-Json)
@{name='private-uat';version='1.0.0';lockfileVersion=3;requires=$true;packages=@{'rootpackage'=$pkg;'node_modules/@electric-sql/pglite'=@{version=$dep.version;resolved=$dep.resolved;integrity=$dep.integrity}}} | ConvertTo-Json -Depth 8 | ForEach-Object { $_.Replace('"rootpackage"','""') } | Set-Content -LiteralPath "$target/package-lock.json" -Encoding ascii
node --check "$target/tools/review-cloud-portal.mjs"
if($LASTEXITCODE){throw 'syntax'}
if((Get-ChildItem -LiteralPath $target -Recurse -File | Select-String -Pattern 'BEGIN (RSA )?PRIVATE KEY|eyJhbGciOi|AIza[A-Za-z0-9_-]{33}' -List)){throw 'check bundle'}

Write-Output $target
} finally {
 Pop-Location
}
