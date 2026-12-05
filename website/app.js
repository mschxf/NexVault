(() => {
  const config = window.NEXVAULT_CONFIG || {};
  const button = document.getElementById("download-button");
  const label = document.getElementById("download-label");
  const message = document.getElementById("download-message");
  const year = document.getElementById("year");
  if (year) year.textContent = new Date().getFullYear();

  const setMessage = (text, isError = false) => {
    message.textContent = text;
    message.classList.toggle("error", isError);
  };

  button.addEventListener("click", async () => {
    const fileId = config.installerFileId || "";
    const key = config.publicDownloadKey || "";
    const apiBase = (config.apiBase || "").replace(/\/$/, "");

    if (!fileId || fileId.includes("PASTE_") || !key || key.includes("PASTE_")) {
      setMessage("The installer download is being configured. Please check back soon.");
      return;
    }

    button.disabled = true;
    label.textContent = "Connecting to NexVault…";
    setMessage("Preparing your secure download…");

    try {
      const response = await fetch(
        `${apiBase}/api/v1/files/${encodeURIComponent(fileId)}/download`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${key}` },
          cache: "no-store"
        }
      );

      if (!response.ok) {
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          throw new Error("The installer is not available right now. Please try again later.");
        }
        throw new Error(`Download failed (HTTP ${response.status}). Please try again.`);
      }

      const blob = await response.blob();
      if (!blob.size) throw new Error("The installer download was empty. Please try again.");

      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = config.installerName || "NexVault-Setup.exe";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setMessage("Your download has started. Thanks for choosing NexVault!");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Download failed. Please try again.", true);
    } finally {
      button.disabled = false;
      label.textContent = "Windows desktop app · .exe";
    }
  });
})();