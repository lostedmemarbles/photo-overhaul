# TODO

- [ ] **JPG → HEIC conversion.** Option to save JPEGs as HEIC for smaller
      files. Browsers can read HEIC only through heic2any and can't write it
      at all, so this needs a HEIC encoder compiled to WASM (e.g. libheif +
      x265). Things to check first: download size, how slow encoding is in the
      browser, and HEVC patent licensing.
