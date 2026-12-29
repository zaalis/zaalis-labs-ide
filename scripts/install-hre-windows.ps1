# Run explicitly from PowerShell with Python 3.13 installed. No administrator required.
$ErrorActionPreference = 'Stop'
$root = Join-Path $HOME '.zaalis'
$requirements = Join-Path $PSScriptRoot 'requirements-windows.txt'
if (!(Test-Path -LiteralPath $requirements)) {
    $requirements = Join-Path $PSScriptRoot '..\src\hre\requirements-windows.txt'
}
$python = Join-Path $root 'hre\Scripts\python.exe'
if (!(Test-Path -LiteralPath $python)) {
    python -m venv (Join-Path $root 'hre')
    if ($LASTEXITCODE) { throw 'Python venv failed' }
}
& $python -m pip install --disable-pip-version-check -r $requirements
if ($LASTEXITCODE) { throw 'HRE dependencies failed' }
$target = Join-Path $root 'qe75'
if (Test-Path -LiteralPath $target) {
    if (!(Test-Path -LiteralPath (Join-Path $target 'bin\pw.exe')) -or
        !(Test-Path -LiteralPath (Join-Path $target 'H.UPF'))) { throw "Incomplete installation in $target. Preserving existing files." }
    Write-Output "Existing Quantum ESPRESSO installation retained in $target"
    return
}
$stage = Join-Path $root ('qe-download-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $stage | Out-Null
$zip = Join-Path $stage 'qe75.zip'
$upf = Join-Path $stage 'H.UPF'
$unpacked = Join-Path $stage 'runtime'
Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/QMatSuite/quantum-espresso-windows-exe/releases/download/qe-7.5-win-oneapi-msmpi/qe-7.5-win-oneapi-msmpi.zip' -OutFile $zip
if ((Get-FileHash -LiteralPath $zip).Hash -ne 'e50ec7368a5b7a964eb5084e0a13464ba2628d4e147c16227e876002ea34fdf7') { throw 'Quantum ESPRESSO SHA256 mismatch' }
Invoke-WebRequest -UseBasicParsing -Uri 'https://pseudopotentials.quantum-espresso.org/upf_files/H.pbe-rrkjus_psl.1.0.0.UPF' -OutFile $upf
if ((Get-FileHash -LiteralPath $upf).Hash -ne 'e03cd098d78e3eeb37cc9f790690f5827234cbc019fb621913391689a9ddacf7') { throw 'UPF SHA256 mismatch' }
Expand-Archive -LiteralPath $zip -DestinationPath $unpacked
Copy-Item -LiteralPath $upf -Destination $unpacked
if (!(Test-Path -LiteralPath (Join-Path $unpacked 'bin\pw.exe'))) { throw 'Missing pw.exe' }
[System.IO.Directory]::Move($unpacked, $target)
Remove-Item -LiteralPath $zip, $upf
Remove-Item -LiteralPath $stage
Write-Output "Quantum ESPRESSO installed in $target"
