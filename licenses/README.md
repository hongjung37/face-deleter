# 포함된 외부 구성 요소

| 파일 | 출처 | 라이선스 |
|---|---|---|
| `app/vendor/face-api.js` | @vladmandic/face-api 1.7.15 | MIT (`face-api-LICENSE.txt`) |
| `app/model/ssd_mobilenetv1_model*` | @vladmandic/face-api 1.7.15 | MIT (`face-api-LICENSE.txt`) |
| `app/model/movenet-multipose.*` | @vladmandic/human-models 3.0.4 | 묶음은 MIT (`human-models-LICENSE.txt`). 원본 모델은 Google MoveNet이며 Apache-2.0으로 알려져 있다(`Apache-2.0.txt`). 원본 배포 페이지에서 직접 확인하지는 못했다 |
- `app/vendor/libheif.js`: libheif-js 1.23.7의 `libheif-wasm/libheif-bundle.js`, LGPL-3.0 (`libheif-LICENSE.txt`). 고치지 않은 원본이며 따로 떨어진 파일이라 다른 판으로 바꿔 끼울 수 있다. 소스는 https://github.com/catdad-experiments/libheif-js 와 https://github.com/strukturag/libheif 에 있다.
- `app/vendor/mediabunny.js`: Mediabunny 1.66.8, MPL-2.0 (`mediabunny-LICENSE.txt`). 고치지 않은 원본이며 소스는 https://github.com/Vanilagy/mediabunny 에 있다.
- `app/vendor/face-api.js` 안에는 TensorFlow.js(Apache-2.0, `Apache-2.0.txt`)가 함께 들어 있다.
