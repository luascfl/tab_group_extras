(function () {
  const api = typeof browser !== "undefined" ? browser : chrome;
  const params = new URLSearchParams(window.location.search);
  const requestId = params.get("requestId") || "";
  const initialTitle = params.get("title") || "";

  const form = document.getElementById("rename-form");
  const input = document.getElementById("group-title");
  const cancelButton = document.getElementById("cancel-button");

  if (input) {
    input.value = initialTitle;
    input.focus();
    input.select();
  }

  function respond(title) {
    if (!requestId) {
      window.close();
      return;
    }

    api.runtime
      .sendMessage({
        type: "rename-current-tab-group-response",
        requestId,
        title
      })
      .finally(() => {
        window.close();
      });
  }

  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = input ? input.value.trim() : "";
      if (!value) {
        if (input) {
          input.focus();
        }
        return;
      }

      respond(value);
    });
  }

  if (cancelButton) {
    cancelButton.addEventListener("click", () => respond(null));
  }

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      respond(null);
    }
  });
})();
