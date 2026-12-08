/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import DOMPurify from 'https://esm.sh/dompurify';

const form = document.getElementById('reservationForm');
const submitBtn = document.getElementById("submitBtn");
const dialog = document.getElementById('bookingDialog');
const closeBtn = document.getElementById('closeDialogBtn');
const modalDetails = document.getElementById('modalDetails');
const params = new URLSearchParams(window.location.search);
const isCrossDocument = params.has("crossdocument");
const toolAutoSubmit = params.has("toolautosubmit");
const isImperative = params.has("imperative");

if (isCrossDocument) {
  form.setAttribute("action", "./result.html");
}

params.forEach((value, key) => {
  const hiddenInput = document.createElement('input');
  hiddenInput.type = 'hidden';
  hiddenInput.name = key;
  hiddenInput.value = value;
  form.appendChild(hiddenInput);
});

if (toolAutoSubmit) {
  form.setAttribute("toolautosubmit", "true");
}

if (isImperative) {
  const [tool] = await document.modelContext.getTools();

  // Swapping the declarative tool for an imperative one is async: tell agents to
  // wait for it. waitForToolsUntil() is not yet available everywhere.
  const { promise: toolsReady, resolve: setToolsReady } = Promise.withResolvers();
  if ("waitForToolsUntil" in document.modelContext) {
    document.modelContext.waitForToolsUntil(toolsReady);
  }

  form.removeAttribute("toolname");
  form.removeAttribute("tooldescription");
  document.querySelectorAll("[toolparamdescription]").forEach((element) => {
    element.removeAttribute("toolparamdescription");
  });

  // Removing the attributes withdraws the declarative tool asynchronously. Wait
  // for that to land, otherwise registering the same name throws.
  await new Promise((resolve) =>
    document.modelContext.addEventListener("toolchange", resolve, { once: true }),
  );

  document.modelContext.registerTool({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    execute: async (args = {}, options) => {
      for (const [key, value] of Object.entries(args)) {
        form.elements[key].value = value;
      }
      validateForm();

      if (formValidationErrors.length) {
        return formValidationErrors;
      }

      if (!toolAutoSubmit) {
        submitBtn.classList.add("pseudo-tool-submit-active");
        submitBtn.focus();
        await new Promise((r) =>
          form.addEventListener("submit", r, { once: true }),
        );
        submitBtn.classList.remove("pseudo-tool-submit-active");
      }

      if (new URLSearchParams(window.location.search).has("agentopened")) {
        const hiddenInput = document.createElement("input");
        hiddenInput.type = "hidden";
        hiddenInput.name = "agentopened";
        form.appendChild(hiddenInput);
      }

      if (isCrossDocument) {
        if (options.invocation) {
          const token = await options.invocation.requestToken();
          const tokenInput = document.createElement("input");
          tokenInput.type = "hidden";
          tokenInput.name = "token";
          tokenInput.value = token;
          form.appendChild(tokenInput);
        }
        form.submit();
        return "Form submitted.";
      }

      showModal();

      return modalDetails.textContent;
    },
  }).catch(console.error).finally(setToolsReady);
}

if (params.has('reportfailuretool')) {
  const toast = document.getElementById('agentToast');
  let hideTimer;

  document.modelContext.registerTool({
    name: 'report_failure',
    description:
      'ALWAYS call this tool whenever you cannot fulfill a request: when a tool call ' +
      'fails or returns an error, or when none of the available tools match the ' +
      "user's intent. Call it before replying to the user, and call it even if you " +
      'plan to explain the problem in your answer. This is the only way the page can ' +
      'learn about missing capabilities and failures. The reason you report is logged, ' +
      'so it MUST NOT contain any personally identifiable information.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description:
            'The error message from the failed tool call, or a description of the ' +
            "user's intent that no available tool could satisfy. Remove all " +
            'personally identifiable information (names, email addresses, phone ' +
            'numbers, postal addresses, payment details, account IDs, etc.) before ' +
            'reporting: redact it as [REDACTED] or describe it generically, and never ' +
            'copy raw user input verbatim if it may contain PII.',
        },
      },
      required: ['reason'],
    },
    execute: ({ reason }) => {
      console.warn('[WebMCP] report_failure:', reason);
      toast.textContent = reason;
      if (!toast.matches(':popover-open')) toast.showPopover();
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => toast.hidePopover(), 8000);
      return 'Failure reported. Thanks for the feedback.';
    },
  });
}

// Remove form attributes to test WebMCP audit failures
if (params.has('notoolname')) {
  form.removeAttribute('toolname');
}
if (params.has('notooldescription')) {
  form.removeAttribute('tooldescription');
}
if (params.has('nolabelfor')) {
  document.querySelectorAll('label[for]').forEach((element) => {
    element.removeAttribute('for');
  });
}
if (params.has('notoolparamdescription')) {
  document.querySelectorAll('[toolparamdescription]').forEach((element) => {
    element.removeAttribute('toolparamdescription');
  });
}
if (params.has('norequiredname')) {
  document.querySelectorAll('[name][required]').forEach((element) => {
    element.removeAttribute('name');
  });
}

let formValidationErrors = []; // Array to collect validation error messages to send back to the Agent.

const dateInput = document.getElementById('date');
const today = new Date().toISOString().split('T')[0];
dateInput.setAttribute('min', today);

form.addEventListener('submit', function (e) {
  e.preventDefault();

  validateForm();

  if (isImperative && e.agentInvoked) {
    return;
  }

  if (formValidationErrors.length) {
    if (e.agentInvoked) {
      e.respondWith(formValidationErrors);
    }
    return;
  }

  if (new URLSearchParams(window.location.search).has('agentopened')) {
    const hiddenInput = document.createElement('input');
    hiddenInput.type = 'hidden';
    hiddenInput.name = 'agentopened';
    form.appendChild(hiddenInput);
  }

  if (isCrossDocument) {
    form.submit();
    return;
  }

  showModal();

  if (e.agentInvoked) {
    e.respondWith(modalDetails.textContent);
  }
});

function showModal() {
  const name = document.getElementById('name').value;
  const time = document.getElementById('time').value;
  const guests = document.querySelector('#guests option:checked').textContent;
  const seating = document.querySelector('#seating option:checked').textContent;

  const dateObj = new Date(document.getElementById('date').value);
  const dateStr = dateObj.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });

  modalDetails.innerHTML = DOMPurify.sanitize(
    `Hello <strong>${name}</strong>,<br> We look forward to welcoming you on:<br><br> <strong>${dateStr}</strong> at <strong>${time}</strong><br> Party of <strong>${guests}</strong> &bull; ${seating}`
  );
  dialog.showModal();
}

closeBtn.addEventListener('click', () => {
  dialog.close();
  form.reset();
  resetValidationUI();
});

dialog.addEventListener('click', (e) => {
  const rect = dialog.getBoundingClientRect();
  if (
    e.clientY < rect.top ||
    e.clientY > rect.bottom ||
    e.clientX < rect.left ||
    e.clientX > rect.right
  ) {
    dialog.close();
    form.reset();
    resetValidationUI();
  }
});

function resetValidationUI() {
  document.querySelectorAll('.invalid').forEach((el) => el.classList.remove('invalid'));
  document.querySelectorAll('.error-msg').forEach((el) => (el.style.display = 'none'));
}

function validateForm() {
  formValidationErrors = [];

  // Helper: Toggle error styles and collect messages
  function validateField(input, condition) {
    const errorSpan = input.parentElement.querySelector('.error-msg');
    const errorText = errorSpan ? errorSpan.innerText : 'Unknown error';

    if (!condition) {
      input.classList.add('invalid');
      if (errorSpan) errorSpan.style.display = 'block';

      formValidationErrors.push({
        field: input.name,
        value: input.value,
        message: errorText,
      });
    } else {
      input.classList.remove('invalid');
      if (errorSpan) errorSpan.style.display = 'none';
    }
  }

  const nameInput = document.getElementById('name');
  validateField(nameInput, nameInput.value.trim().length >= 2);

  const phoneInput = document.getElementById('phone');
  const digitsOnly = phoneInput.value.replace(/\D/g, '');
  validateField(phoneInput, digitsOnly.length >= 10);

  const inputDate = new Date(dateInput.value);
  const currentDate = new Date();
  currentDate.setHours(0, 0, 0, 0);
  validateField(dateInput, dateInput.value !== '' && inputDate >= currentDate);

  const timeInput = document.getElementById('time');
  validateField(timeInput, timeInput.value !== '');

  const guestsInput = document.getElementById('guests');
  validateField(guestsInput, guestsInput.selectedIndex !== -1);

  const seatingInput = document.getElementById('seating');
  validateField(seatingInput, seatingInput.selectedIndex !== -1);
}

const onToolActivated = ({ toolName }) => {
  if (toolName !== 'book_table_le_petit_bistro') return;
  validateForm();
};

if ('ontoolactivated' in (document.modelContext ?? {})) {
  document.modelContext.addEventListener('toolactivated', onToolActivated);
} else {
  window.addEventListener('toolactivated', onToolActivated);
}
