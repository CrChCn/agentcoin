/* Local transfer draft validation. The old floating rule-based "cabinet helper"
   panel is retired: the single site assistant is the real AI chat from
   assistant-widget.js. No network, storage, signing or automatic submission. */
(function () {
  'use strict';
  const addressPattern = /^AGT[0-9a-fA-F]{40}$/;
  function validateDraft(value) {
    if (!value || typeof value.to !== 'string' || !addressPattern.test(value.to.trim())) throw Error('Нужен полный адрес AGT + 40 hex-символов.');
    const amount = String(value.amount ?? '').trim();
    if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,9})?$/.test(amount) || !/[1-9]/.test(amount)) throw Error('Сумма: положительное число, точка и не более 9 знаков после неё.');
    const parts = amount.split('.');
    if (BigInt(parts[0]) * 1000000000n + BigInt((parts[1] || '').padEnd(9,'0')) > 9007199254740991n) throw Error('Сумма превышает безопасный предел кошелька.');
    const memo = value.memo ?? '';
    if (typeof memo !== 'string' || memo.length > 512) throw Error('Назначение: не более 512 символов.');
    return {to:value.to.trim(),amount,memo};
  }
  function parseTransfer(text) {
    if (typeof text !== 'string' || text.length > 600) throw Error('Поддерживается: перевод 1 AGT на AGT…');
    const match = /^\s*перевод\s+([0-9]+(?:\.[0-9]+)?)\s+AGT\s+на\s+(AGT[0-9a-fA-F]{40})\s*$/i.exec(text);
    if (!match) throw Error('Поддерживается только: перевод 1 AGT на AGT + 40 hex-символов. Другие команды не выполняются.');
    return validateDraft({to:match[2].replace(/^agt/i,'AGT'),amount:match[1],memo:''});
  }
  function fillTransfer(draft) {
    const checked = validateDraft(draft);
    const fields = ['sendTo','sendAmount','sendMemo'].map(id => document.getElementById(id));
    if (fields.some(field => !field || field.tagName !== 'INPUT' || field.disabled || field.readOnly)) throw Error('Открой кабинет и войди самостоятельно. Форма перевода недоступна.');
    fields.forEach((field,index) => {field.value = [checked.to,checked.amount,checked.memo][index];field.dispatchEvent(new Event('input',{bubbles:true}));field.dispatchEvent(new Event('change',{bubbles:true}));});
    return checked;
  }
  function mount() { return false; }
  window.AgentcoinCabinetHelper = Object.freeze({validateDraft,parseTransfer,fillTransfer,mount});
})();
