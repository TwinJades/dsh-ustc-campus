import React from 'react';
import { MdButton } from './ui.jsx';

export function FaultReportButton({ fault, tool, onReportFault, label = '报告问题' }) {
  if (!fault || fault.reportable !== true || typeof onReportFault !== 'function') return null;
  return (
    <MdButton
      variant="text"
      size="sm"
      onClick={() => onReportFault(tool, fault)}
    >
      {label}
    </MdButton>
  );
}
