# Run from source, or compile the same indicator for the Windows installer.
param([string]$OutputAssembly)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Xaml,UIAutomationTypes
$refs = @('PresentationFramework','PresentationCore','WindowsBase','System.Xaml','UIAutomationTypes') | ForEach-Object { [Reflection.Assembly]::LoadWithPartialName($_).Location }
$options = @{}
if ($OutputAssembly) {
  $options.OutputAssembly = $OutputAssembly
  $options.OutputType = 'ConsoleApplication'
}
Add-Type -Path (Join-Path $PSScriptRoot 'desktop-activity.cs') -ReferencedAssemblies ($refs + @('System.Windows.Forms','System.Drawing','System','System.Core')) @options
if (!$OutputAssembly) { [PromActivity]::Run() }
