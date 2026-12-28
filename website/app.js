(() => {
  const config = window.NEXVAULT_CONFIG || {};
  const button = document.getElementById("download-button");
  const label = document.getElementById("download-label");
  const message = document.getElementById("download-message");
  const year = document.getElementById("year");
  if (year) year.textContent = new Date().getFullYear();\n\n  const slider = document.getElementById("storage-slider");\n  const amount = document.getElementById("storage-amount");\n  const price = document.getElementById("storage-price");\n  const updatePrice = () => {\n    if (!slider || !amount || !price) return;\n    const gb = Number(slider.value);\n    amount.textContent = gb >= 1000 ? "1 TB" : `${gb} GB`;\n    price.innerHTML = `${Math.round(gb / 100)}<span>/mo</span>`;\n    slider.setAttribute("aria-valuetext", `${gb} gigabytes, ${Math.round(gb / 100)} dollars per month`);\n  };\n  if (slider) { slider.addEventListener("input", updatePrice); updatePrice(); }

  const setMessage = (text, isError = false) => {
    message.textContent = text;
    message.classList.toggle("error", isError);
  };

  button.addEventListener("click", async () => {
    let fileId = config.installerFileId || "";
    const key = config.publicDownloadKey || "";
    const apiBase = (config.apiBase || "").replace(/\/$/, "");
    const installerName = config.installerName || "NexVault-Setup.exe";

    if (fileId.includes("PASTE_")) fileId = "";
    if (!key || key.includes("PASTE_") || !apiBase) {
      setMessage("The installer download is being configured. Please check back soon.");
      return;
    }

    button.disabled = true;
    label.textContent = "Connecting to NexVault…";
    setMessage("Finding the Windows installer…");

    try {
      if (!fileId) {
        const listResponse = await fetch(`${apiBase}/api/v1/files`, {
          method: "GET",
          headers: { Authorization: `Bearer ${key}` },
          cache: "no-store"
        });
        if (!listResponse.ok) {
          if (listResponse.status === 401 || listResponse.status === 403) {
            throw new Error("The installer download key is invalid or does not have access to the installer.");
          }
          throw new Error(`Could not find the installer (HTTP ${listResponse.status}).`);
        }
        const data = await listResponse.json();
        const files = Array.isArray(data.files) ? data.files : [];
        const exactMatch = files.find(file =>
          typeof file.name === "string" &&
          file.name.toLowerCase() === installerName.toLowerCase()
        );
        const exeFiles = files.filter(file =>
          typeof file.name === "string" && file.name.toLowerCase().endsWith(".exe")
        );
        const installer = exactMatch || (exeFiles.length === 1 ? exeFiles[0] : null);
        if (!installer || !installer.id) {
          throw new Error(
            files.length === 0
              ? "No files are visible to the download key. Check that the installer is uploaded and that this key is scoped to it with files:read permission."
              : `Could not identify one Windows installer. The key can see ${exeFiles.length} .exe files. Rename the installer to "${installerName}" or configure its file ID.`
          );
        }
        fileId = installer.id;
      }

      label.textContent = "Preparing download…";
      setMessage("Preparing your secure download…");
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
          throw new Error("The installer is not available right now. Check that the API key is scoped to the Windows installer.");
        }
        throw new Error(`Download failed (HTTP ${response.status}). Please try again.`);
      }

      const blob = await response.blob();
      if (!blob.size) throw new Error("The installer download was empty. Please try again.");

      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = installerName;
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
