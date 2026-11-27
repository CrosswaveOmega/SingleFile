#!/bin/bash

if ! command -v zip &> /dev/null; then
    echo "zip is required, please install it"
    exit 1
fi

npm ci

./build.sh

rm -f singlefile-extension-source.zip
zip -r singlefile-extension-source.zip README-BUILD.md manifest.json package.json package-lock.json _locales src rollup*.js eslint.config.mjs build-extension.sh build.sh single-file-core 

rm -f singlefile-extension-firefox.zip

rm -rf .staging
mkdir .staging
cp manifest.json .staging/
cp -R lib _locales src .staging

(cd .staging && zip -r ../singlefile-extension-firefox.zip manifest.json lib _locales src)

rm -rf .staging
