$root = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')
$exe = Join-Path $root 'desktop\target\release\clastar-studio.exe'
$ws = New-Object -ComObject WScript.Shell

if (Test-Path -LiteralPath $exe) {
    $lnk = Join-Path $desktop '像素工坊 (桌面版).lnk'
    $sc = $ws.CreateShortcut($lnk)
    $sc.TargetPath = $exe
    $sc.WorkingDirectory = (Split-Path -Parent $exe)
    $icon = Join-Path $root 'clastar.ico'
    if (Test-Path -LiteralPath $icon) { $sc.IconLocation = $icon + ',0' }
    $sc.Description = '启动像素工坊（Tauri 桌面版）'
    $sc.Save()
    Write-Output ("OK exe lnk -> " + $lnk)
    Write-Output ("   target = " + $sc.TargetPath)
} else {
    Write-Output ("MISSING exe: " + $exe)
}
