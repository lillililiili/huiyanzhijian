param([Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Result)
$ErrorActionPreference = 'Stop'
$documents = Get-Content -LiteralPath $Source -Raw -Encoding utf8 | ConvertFrom-Json
$rendered = @{}
foreach ($doc in $documents) {
    $rendered[$doc.key] = (ConvertFrom-Markdown -LiteralPath $doc.path).Html
}
$rendered | ConvertTo-Json -Depth 4 -Compress | Set-Content -LiteralPath $Result -Encoding utf8NoBOM
