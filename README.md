# VETKA_DWG — каталог точек съёмки → чертёж под шаблон фирмы

Фото полевого абриса → координаты точек → DXF, собранный по **собственному шаблону
фирмы**: 444 именованных блока, 8 шагов пайплайна, слои и высоты берутся из шаблона,
а не из скрипта.

**Этот репозиторий — не исходники пайплайна, а просмотрщик одного прогона:** трасса
решений по каждой точке, метрики, видео. Пайплайн проприетарный и публично не
выкладывается — показываю то, что можно проверить: что именно было решено и с каким
результатом.

- Демо прогона: **http://kukhto.is-a.dev/cad/**
- Лист: `18-Б-5;G`, тип съёмки `СТ`
- База: `18-Б-5;G.bare2.dxf` — 3 013 объектов, 0 отметок (эталон на вход не подавался)

## Измеренный прогон

| Метрика | Значение |
|---|---|
| Точек в каталоге | 35 |
| Вставлено блоков | 24 (пропущено 0) |
| Совпало с решением владельца чертежа | 22 из 24 |
| agreement | 0.829 |
| precision / recall | 0.833 / 0.909 |
| Ошибка планового положения | медиана 0.00 м · p95 0.22 м · max 0.25 м |
| Слой верный | 19 из 24 |
| Время прохода | 6.27 с (чтение базы 3.34 + вставка 1.48 + приёмка 1.44) |

## Два контроля, оба видны на экране

1. **Внутренняя приёмка — PASS:** 0 критичных нарушений, все 24 блока прошли
   нормализацию и допуски.
2. **Контроль по эталону — FAIL, 4 критичных:** 2 отметки эталона отсутствуют в файле
   (точки 4 и 33), 1 с неверным значением (точка 20: эталон 154.14, в файле 153.49),
   1 на неверном слое (точка 18: `14 РЕЛЬЕФ` → `02 СТРОЕНИЯ`); плюс 2 группы именованных
   блоков расходятся с эталоном (`12000000`).

Публикую оба вердикта, а не только зелёный: смысл прогона в том, что расхождения
видны до сдачи, а не после.

## Что в репозитории

```
st/                 просмотрщик прогона: index.html, app.js, st.css
st/data/trace.json  трасса решений по 35 точкам
st/data/metrics.json метрики прогона и два контроля
st/st-run.mp4       запись прохода (16 МБ)
index.html, app.js  просмотрщик второго листа — исполнительная съёмка водопровода
data/trace.json     трасса этого листа
sw.js               офлайн-просмотр
```

Локально: `python -m http.server` в корне репозитория → открыть `/st/`.

## Пайплайн (описание без кода)

Фото абриса → распознавание подписей и высот → привязка к каталогу точек → выбор блока
по слою и типу объекта → вставка в шаблон → нормализация имён и слоёв → приёмка по
допускам → DXF + отчёт с трассой. 8 шагов, каждый пишет в трассу вход и решение.

---

## EN

**Field-sketch photo → DXF built on the firm's own template.** 444 named blocks, 8-step
pipeline; layers and heights come from the template, not from a script.

This repository is **a viewer for one measured run**, not the pipeline source (the pipeline
is proprietary): decision trace for all 35 catalog points, metrics, and a video of the run.

Measured on sheet `18-Б-5;G` (survey base: 3,013 objects, 0 elevation marks — no reference
fed to the input): 24 blocks inserted, 22 matching the drawing owner's decision,
agreement 0.829, precision 0.833 / recall 0.909, plan error p95 0.22 m (max 0.25 m),
correct layer 19/24, whole pass 6.27 s.

Two verdicts are shown side by side: the internal acceptance gate **PASS** (0 critical) and
the reference-etalon control **FAIL** (4 critical: 2 missing marks, 1 wrong value, 1 wrong
layer, 2 block groups off). Publishing the failing check is the point — the disagreement is
visible before handover, not after.

Live demo: http://kukhto.is-a.dev/cad/ · local: `python -m http.server` → `/st/`.

## Лицензия / License

MIT — см. [LICENSE](LICENSE). Код просмотрщика и артефакты прогона открыты; сам пайплайн
остаётся проприетарным.
