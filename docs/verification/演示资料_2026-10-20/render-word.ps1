$ErrorActionPreference = 'Stop'
$taskRoot = 'E:\huiyanzhijian'
$taskOut = Join-Path $taskRoot 'output\playwright\huiyan-manual\render'
New-Item -ItemType Directory -Path $taskOut -Force | Out-Null
foreach ($item in @(
        @{Name='script'; File='慧眼智检_现场演示脚本_V1.0.docx'},
        @{Name='manual'; File='慧眼智检_操作手册_含截图_V1.0.docx'}
)) {
    $wordApp = New-Object -ComObject Word.Application
    $existingCount = $wordApp.Documents.Count
    if ($existingCount -eq 0) { $wordApp.Visible = $false }
    try {
        $inputPath = Join-Path $taskRoot ('docs\交付\演示资料_2026-10-20\' + $item.File)
        $pdfPath = Join-Path $taskOut ($item.Name + '.pdf')
        $wordDoc = $wordApp.Documents.Open($inputPath, $false, $true, $false)
        try {
            $wordDoc.Repaginate()
            $wordDoc.ExportAsFixedFormat($pdfPath, 17)
            Write-Output ('Exported: ' + $pdfPath)
        }
        finally {
            $wordDoc.Close(0)
            [System.Runtime.InteropServices.Marshal]::ReleaseComObject($wordDoc) | Out-Null
        }
    } finally {
        try {
            if ($existingCount -eq 0 -and $wordApp.Documents.Count -eq 0) { $wordApp.Quit() }
        } catch [System.Runtime.InteropServices.COMException] {
            # WPS can close its automation server when the last document closes.
            if ($_.Exception.HResult -ne -2147023174) { throw }
        }
        [System.Runtime.InteropServices.Marshal]::ReleaseComObject($wordApp) | Out-Null
    }
}
