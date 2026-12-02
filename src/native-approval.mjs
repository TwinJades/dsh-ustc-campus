import { spawn } from 'node:child_process';
import { join } from 'node:path';

// The renderer can request this window, but never supplies its decision or the
// displayed transaction. Only the fixed child script can answer on stdout.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
if (-not [Environment]::UserInteractive) { exit 1 }
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CampusApprovalWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
}
'@
[Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
try {
  $form.Text = '科大校园工作台 · 外部操作确认'
  $form.StartPosition = [Windows.Forms.FormStartPosition]::CenterScreen
  $form.ClientSize = [Drawing.Size]::new(600, 410)
  $form.MinimumSize = [Drawing.Size]::new(500, 290)
  $form.TopMost = $true
  $form.MinimizeBox = $false
  $form.Font = [Drawing.SystemFonts]::MessageBoxFont
  $layout = [Windows.Forms.TableLayoutPanel]::new()
  $layout.Dock = [Windows.Forms.DockStyle]::Fill
  $layout.Padding = [Windows.Forms.Padding]::new(12)
  $layout.ColumnCount = 1
  $layout.RowCount = 3
  [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new([Windows.Forms.SizeType]::AutoSize))
  [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new([Windows.Forms.SizeType]::Percent, 100))
  [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new([Windows.Forms.SizeType]::AutoSize))
  $heading = [Windows.Forms.Label]::new()
  $heading.AutoSize = $true
  $heading.Text = [string]$request.heading
  $details = [Windows.Forms.TextBox]::new()
  $details.Multiline = $true
  $details.ReadOnly = $true
  $details.ScrollBars = [Windows.Forms.ScrollBars]::Vertical
  $details.Dock = [Windows.Forms.DockStyle]::Fill
  $details.Text = [string]$request.details
  $details.AccessibleName = '待确认的操作内容'
  $buttons = [Windows.Forms.FlowLayoutPanel]::new()
  $buttons.AutoSize = $true
  $buttons.FlowDirection = [Windows.Forms.FlowDirection]::RightToLeft
  $buttons.Dock = [Windows.Forms.DockStyle]::Fill
  $cancel = [Windows.Forms.Button]::new()
  $cancel.Text = '取消（不提交）'
  $cancel.AutoSize = $true
  $cancel.DialogResult = [Windows.Forms.DialogResult]::Cancel
  $approve = [Windows.Forms.Button]::new()
  $approve.Text = '确认提交'
  $approve.AutoSize = $true
  $approve.DialogResult = [Windows.Forms.DialogResult]::OK
  $buttons.Controls.Add($approve)
  $buttons.Controls.Add($cancel)
  $layout.Controls.Add($heading, 0, 0)
  $layout.Controls.Add($details, 0, 1)
  $layout.Controls.Add($buttons, 0, 2)
  $form.Controls.Add($layout)
  $form.AcceptButton = $cancel
  $form.CancelButton = $cancel
  $form.ActiveControl = $cancel
  # Node suppresses the console; also undo the inherited hidden-window flag
  # for this form itself before accepting a decision.
  $form.Add_Shown({
    [void][CampusApprovalWindow]::ShowWindow($form.Handle, 5)
    $form.Activate()
  })
  $decision = $form.ShowDialog()
  if ($decision -eq [Windows.Forms.DialogResult]::OK) { [Console]::Write('approved') }
  else { [Console]::Write('cancelled') }
} finally { $form.Dispose() }
`;
const encoded = Buffer.from(script, 'utf16le').toString('base64');
const headings = {
  bb: '将所列材料提交到学校 Blackboard？',
  library: '将所列时段提交给西区图书馆？'
};

export function createNativeApproval() {
  let pending = false;
  return async function approve(operation, details, signal) {
    if (process.platform !== 'win32' || signal?.aborted || !Object.hasOwn(headings, operation)
      || typeof details !== 'string' || !details || details.length > 16_384) return 'unavailable';
    if (pending) return 'busy';
    pending = true;
    try {
      return await new Promise(resolve => {
        const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const child = spawn(exe, ['-NoLogo','-NoProfile','-NonInteractive','-STA','-EncodedCommand',encoded], {
          windowsHide:true, stdio:['pipe','pipe','ignore']
        });
        if (!child.stdin || !child.stdout) {
          child.on('error', () => {});
          child.kill();
          resolve('unavailable');
          return;
        }
        let output = '';
        let interrupted = false;
        const stop = () => { interrupted = true; child.kill(); };
        const timer = setTimeout(stop, 90_000);
        signal?.addEventListener('abort', stop, {once:true});
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          output += chunk;
          if (output.length > 16) stop();
        });
        child.stdin.on('error', stop);
        child.on('error', stop);
        child.on('close', code => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', stop);
          resolve(!interrupted && code === 0 && !signal?.aborted && ['approved','cancelled'].includes(output) ? output : 'unavailable');
        });
        child.stdin.end(JSON.stringify({heading:headings[operation],details}));
      });
    } finally { pending = false; }
  };
}

// Quote externally sourced fields, including line breaks and bidi controls,
// so their contents cannot visually masquerade as another summary field.
export function approvalText(value) {
  return JSON.stringify(value ?? '').replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, c=>`\\u${c.charCodeAt(0).toString(16).padStart(4,'0')}`);
}

export function approvalFailure(decision) {
  if (decision === 'cancelled') return '已取消，没有提交。';
  if (decision === 'busy') return '已有一个 Windows 确认窗口，请先处理；没有提交本操作。';
  return '未能取得 Windows 原生确认，没有提交。';
}
