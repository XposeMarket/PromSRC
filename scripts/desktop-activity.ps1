# Windows checkout runner. All interaction is local to the child stdin/stdout pair.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Xaml,UIAutomationTypes
$refs = @('PresentationFramework','PresentationCore','WindowsBase','System.Xaml','UIAutomationTypes') | ForEach-Object { [Reflection.Assembly]::LoadWithPartialName($_).Location }
Add-Type -Path (Join-Path $PSScriptRoot 'desktop-activity.cs') -ReferencedAssemblies ($refs + @('System.Windows.Forms','System.Drawing','System','System.Core'))
[PromActivity]::Run()
