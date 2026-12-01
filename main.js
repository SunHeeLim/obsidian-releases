const { Plugin, Notice, MarkdownView, PluginSettingTab, Setting } = require("obsidian");

const DEFAULT_SETTINGS = {
  headerText: "Base64 이미지 블록",
  defaultBlockTitle: "Base64 이미지"
};

module.exports = class Base64ImageBlockPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.activeLightbox = null;

    this.addSettingTab(new Base64ImageSettingTab(this.app, this));

    // ESC 키로 크기보기 라이트박스 닫기
    this.registerDomEvent(document, "keydown", (evt) => {
      if (evt.key === "Escape" && this.activeLightbox) {
        this.closeLightbox();
      }
    });

    // 1. 클립보드 이미지 붙여넣기 가로채기
    this.registerDomEvent(
      document,
      "paste",
      (evt) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!activeView || !activeView.editor) return;

        const target = evt.target;
        if (!(target instanceof Node) || !activeView.containerEl.contains(target)) {
          return;
        }

        const imageFile = this.extractImageFileFromDataTransfer(evt.clipboardData);
        if (!imageFile) return;

        const basePos = activeView.editor.somethingSelected()
          ? activeView.editor.getCursor("to")
          : activeView.editor.getCursor();

        this.consumeAndInsertBase64Block(evt, activeView.editor, imageFile, basePos);
      },
      true
    );

    // 2. 드래그 오버 허용
    this.registerDomEvent(
      document,
      "dragover",
      (evt) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!activeView || !activeView.editor) return;

        const target = evt.target;
        if (!(target instanceof Node) || !activeView.containerEl.contains(target)) {
          return;
        }

        const hasImage = this.hasImageInDataTransfer(evt.dataTransfer);
        if (hasImage) {
          evt.preventDefault();
        }
      },
      true
    );

    // 3. 이미지 파일 드래그 앤 드롭 가로채기
    this.registerDomEvent(
      document,
      "drop",
      (evt) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!activeView || !activeView.editor) return;

        const target = evt.target;
        if (!(target instanceof Node) || !activeView.containerEl.contains(target)) {
          return;
        }

        const imageFile = this.extractImageFileFromDataTransfer(evt.dataTransfer);
        if (!imageFile) return;

        const dropPos = this.resolveDropPosition(activeView, evt);
        if (dropPos) {
          activeView.editor.setCursor(dropPos);
        }

        this.consumeAndInsertBase64Block(
          evt,
          activeView.editor,
          imageFile,
          dropPos || activeView.editor.getCursor()
        );
      },
      true
    );

    // 4. base64-img 코드 블록 렌더링
    this.registerMarkdownCodeBlockProcessor("base64-img", (source, el, ctx) => {
      const parsed = this.parseBlockSource(source);
      if (!parsed.base64) {
        el.createEl("div", { text: "유효한 Base64 데이터가 없습니다." });
        return;
      }

      const dataUrl = `data:${parsed.mime};base64,${parsed.base64}`;
      const displayTitle = parsed.title || parsed.name;
      const wrapper = el.createDiv({ cls: "b64-img-wrapper" });

      // 상단 헤더 + 크기보기 버튼 + 삭제 버튼
      const header = wrapper.createDiv({ cls: "b64-img-header" });
      const defaultHeaderText =
        (this.settings && this.settings.headerText && this.settings.headerText.trim()) ||
        DEFAULT_SETTINGS.headerText;
      const labelText = parsed.title ? parsed.title : defaultHeaderText;

      header.createEl("span", {
        cls: "b64-img-meta",
        text: labelText
      });

      const actions = header.createDiv({ cls: "b64-img-header-actions" });

      const zoomBtn = actions.createEl("button", {
        cls: "b64-img-zoom-btn",
        text: "크기보기"
      });
      zoomBtn.addEventListener("click", () => {
        this.openLightbox(dataUrl, displayTitle, parsed.name);
      });

      const deleteBtn = actions.createEl("button", {
        cls: "b64-img-delete-btn",
        text: "삭제"
      });
      deleteBtn.addEventListener("click", () => {
        this.deleteCodeBlock(el, ctx);
      });

      // 미리보기 영역
      const previewBox = wrapper.createDiv({ cls: "b64-img-preview-box" });
      const img = previewBox.createEl("img", {
        cls: "b64-img-preview-img",
        attr: {
          src: dataUrl,
          alt: displayTitle
        }
      });

      img.addEventListener("click", () => {
        this.openLightbox(dataUrl, displayTitle, parsed.name);
      });

      img.onerror = () => {
        previewBox.setText("이미지를 디코딩할 수 없습니다. 문자열을 확인하세요.");
      };

      // 하단 정보 및 다운로드 버튼
      const footer = wrapper.createDiv({ cls: "b64-img-footer" });
      footer.createDiv({
        cls: "b64-img-meta",
        text: `${parsed.name} (${parsed.mime})`
      });

      const downloadBtn = footer.createEl("button", {
        cls: "b64-img-download-btn",
        text: "이미지 다운로드"
      });

      downloadBtn.addEventListener("click", () => {
        this.downloadBase64Image(parsed.base64, parsed.mime, parsed.name);
      });
    });
  }

  onunload() {
    this.closeLightbox();
  }

  resolveDropPosition(view, evt) {
    const editor = view.editor;
    const coords = { left: evt.clientX, top: evt.clientY };

    // 1) Obsidian Editor posAtCoords 시도
    if (typeof editor.posAtCoords === "function") {
      const pos = editor.posAtCoords(coords);
      if (pos && typeof pos.line === "number") {
        return { line: pos.line, ch: pos.ch || 0 };
      }
    }

    // 2) CodeMirror 6 뷰가 있는 경우 cm.posAtCoords 시도
    if (editor.cm && typeof editor.cm.posAtCoords === "function") {
      const cmPos = editor.cm.posAtCoords(coords, false);
      if (cmPos !== null && editor.cm.state && editor.cm.state.doc) {
        const lineObj = editor.cm.state.doc.lineAt(cmPos);
        return {
          line: Math.max(0, lineObj.number - 1),
          ch: Math.max(0, cmPos - lineObj.from)
        };
      }
    }

    // 3) 드롭 Y좌표 기준 에디터 줄 높이로 라인 추정
    const scroller =
      view.containerEl.querySelector(".cm-scroller") ||
      view.containerEl.querySelector(".markdown-source-view") ||
      view.containerEl;
    const rect = scroller.getBoundingClientRect();
    const scrollTop = scroller.scrollTop || 0;
    const relativeY = evt.clientY - rect.top + scrollTop;
    const lineHeight =
      (editor.cm && editor.cm.defaultLineHeight) ||
      parseFloat(getComputedStyle(scroller).lineHeight) ||
      24;

    if (relativeY >= 0 && lineHeight > 0) {
      const estimatedLine = Math.min(
        Math.max(0, Math.floor(relativeY / lineHeight)),
        Math.max(0, editor.lineCount() - 1)
      );
      return { line: estimatedLine, ch: 0 };
    }

    return null;
  }

  openLightbox(src, title, fileName) {
    this.closeLightbox();

    const backdrop = document.createElement("div");
    backdrop.className = "b64-img-lightbox-backdrop";

    const content = document.createElement("div");
    content.className = "b64-img-lightbox-content";

    const topBar = document.createElement("div");
    topBar.className = "b64-img-lightbox-bar";

    const titleEl = document.createElement("span");
    titleEl.textContent = title || fileName || "이미지 미리보기";

    const closeBtn = document.createElement("button");
    closeBtn.className = "b64-img-lightbox-close";
    closeBtn.textContent = "닫기 ×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.closeLightbox();
    });

    topBar.appendChild(titleEl);
    topBar.appendChild(closeBtn);

    const fullImg = document.createElement("img");
    fullImg.className = "b64-img-lightbox-img";
    fullImg.src = src;
    fullImg.alt = title || fileName || "확대 이미지";
    fullImg.addEventListener("click", (e) => {
      e.stopPropagation();
      this.closeLightbox();
    });

    content.appendChild(topBar);
    content.appendChild(fullImg);
    backdrop.appendChild(content);

    backdrop.addEventListener("click", () => {
      this.closeLightbox();
    });

    document.body.appendChild(backdrop);
    this.activeLightbox = backdrop;
  }

  closeLightbox() {
    if (this.activeLightbox && this.activeLightbox.parentNode) {
      this.activeLightbox.parentNode.removeChild(this.activeLightbox);
    }
    this.activeLightbox = null;
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  deleteCodeBlock(el, ctx) {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!activeView || !activeView.editor) {
      new Notice("편집 가능한 노트를 찾을 수 없습니다.");
      return;
    }

    const sectionInfo = ctx.getSectionInfo(el);
    if (!sectionInfo) {
      new Notice("코드 블록 위치를 확인할 수 없어 삭제하지 못했습니다.");
      return;
    }

    const editor = activeView.editor;
    const lineCount = editor.lineCount();
    const startLine = sectionInfo.lineStart;
    const endLine = sectionInfo.lineEnd;

    if (endLine + 1 < lineCount) {
      editor.replaceRange(
        "",
        { line: startLine, ch: 0 },
        { line: endLine + 1, ch: 0 }
      );
    } else if (startLine > 0) {
      const prevLineLen = editor.getLine(startLine - 1).length;
      editor.replaceRange(
        "",
        { line: startLine - 1, ch: prevLineLen },
        { line: endLine, ch: editor.getLine(endLine).length }
      );
    } else {
      editor.replaceRange(
        "",
        { line: startLine, ch: 0 },
        { line: endLine, ch: editor.getLine(endLine).length }
      );
    }

    new Notice("Base64 이미지 블록을 삭제했습니다.");
  }

  consumeAndInsertBase64Block(evt, editor, imageFile, anchorPos) {
    evt.preventDefault();
    evt.stopPropagation();
    if (typeof evt.stopImmediatePropagation === "function") {
      evt.stopImmediatePropagation();
    }

    const basePos = anchorPos || editor.getCursor();
    const targetLine = Math.min(Math.max(0, basePos.line), Math.max(0, editor.lineCount() - 1));
    const targetLineText = editor.getLine(targetLine) || "";
    const insertStartPos = { line: targetLine, ch: targetLineText.length };

    const reader = new FileReader();

    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") return;

      const mime = imageFile.type || "image/png";
      const ext = (mime.split("/")[1] || "png").replace("+xml", "");
      const base64Payload = result.split(",")[1] || "";
      const safeName =
        imageFile.name && imageFile.name !== "image.png"
          ? imageFile.name
          : `dropped-${Date.now()}.${ext}`;

      const defaultTitle =
        (this.settings && this.settings.defaultBlockTitle && this.settings.defaultBlockTitle.trim()) ||
        DEFAULT_SETTINGS.defaultBlockTitle;

      const blockLines = [
        "```base64-img",
        `title: ${defaultTitle}`,
        `name: ${safeName}`,
        `mime: ${mime}`,
        base64Payload,
        "```"
      ];

      const textToInsert = `\n${blockLines.join("\n")}\n`;
      editor.replaceRange(textToInsert, insertStartPos, insertStartPos);
    };

    reader.onerror = () => {
      new Notice("이미지를 Base64로 변환하지 못했습니다.");
    };

    reader.readAsDataURL(imageFile);
  }

  hasImageInDataTransfer(dataTransfer) {
    if (!dataTransfer) return false;

    if (dataTransfer.files) {
      for (let i = 0; i < dataTransfer.files.length; i++) {
        const f = dataTransfer.files[i];
        if (f && f.type && f.type.startsWith("image/")) return true;
      }
    }

    if (dataTransfer.items) {
      for (let i = 0; i < dataTransfer.items.length; i++) {
        const it = dataTransfer.items[i];
        if (it && it.type && it.type.startsWith("image/")) return true;
      }
    }

    return false;
  }

  extractImageFileFromDataTransfer(dataTransfer) {
    if (!dataTransfer) return null;

    if (dataTransfer.files) {
      for (let i = 0; i < dataTransfer.files.length; i++) {
        const file = dataTransfer.files[i];
        if (file && file.type && file.type.startsWith("image/")) {
          return file;
        }
      }
    }

    if (dataTransfer.items) {
      for (let i = 0; i < dataTransfer.items.length; i++) {
        const item = dataTransfer.items[i];
        if (item.kind === "file" && item.type && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) return file;
        }
      }
    }

    return null;
  }

  parseBlockSource(raw) {
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    let title = "";
    let name = "image.png";
    let mime = "image/png";
    const b64Parts = [];

    for (const line of lines) {
      if (line.startsWith("title:")) {
        title = line.replace(/^title:\s*/, "").trim();
      } else if (line.startsWith("name:")) {
        name = line.replace(/^name:\s*/, "").trim() || name;
      } else if (line.startsWith("mime:")) {
        mime = line.replace(/^mime:\s*/, "").trim() || mime;
      } else {
        b64Parts.push(line);
      }
    }

    const cleanedBase64 = b64Parts
      .join("")
      .replace(/^data:image\/[^;]+;base64,/, "")
      .trim();

    return { title, name, mime, base64: cleanedBase64 };
  }

  downloadBase64Image(base64, mime, fileName) {
    try {
      const byteCharacters = atob(base64);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      const blob = new Blob([byteArray], { type: mime });

      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      new Notice(`다운로드 완료: ${fileName}`);
    } catch (err) {
      new Notice("이미지 변환 중 오류가 발생했습니다.");
      console.error(err);
    }
  }
};

class Base64ImageSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Base64 Image Block 설정" });

    new Setting(containerEl)
      .setName("상단 헤더 기본 문구")
      .setDesc("블록에 title: 항목이 없을 때 상단 왼쪽에 표시할 기본 텍스트를 설정합니다.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.headerText)
          .setValue(this.plugin.settings.headerText)
          .onChange(async (value) => {
            this.plugin.settings.headerText = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("삽입 블록 기본 title 값")
      .setDesc("이미지 추가 시 코드 블록에 기본으로 들어갈 title: 값을 설정합니다.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.defaultBlockTitle)
          .setValue(this.plugin.settings.defaultBlockTitle)
          .onChange(async (value) => {
            this.plugin.settings.defaultBlockTitle = value;
            await this.plugin.saveSettings();
          })
      );
  }
}