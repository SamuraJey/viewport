# Repository Coverage

[Full report](https://htmlpreview.github.io/?https://github.com/SamuraJey/viewport/blob/python-coverage-comment-action-data/htmlcov/index.html)

| Name                                                    |    Stmts |     Miss |   Branch |   BrPart |   Cover |   Missing |
|-------------------------------------------------------- | -------: | -------: | -------: | -------: | ------: | --------: |
| src/viewport/\_\_init\_\_.py                            |        4 |        2 |        2 |        1 |     50% |       7-9 |
| src/viewport/admin/\_\_init\_\_.py                      |        3 |        0 |        0 |        0 |    100% |           |
| src/viewport/admin/application.py                       |      148 |       17 |       50 |       11 |     83% |32-\>37, 47-48, 50, 52, 54-56, 58, 70, 79, 82-86, 124, 190 |
| src/viewport/admin/auth.py                              |       66 |       12 |       14 |        5 |     79% |33, 51-52, 64-65, 71, 74, 84-85, 93-94, 107 |
| src/viewport/admin/i18n.py                              |       14 |        0 |        2 |        0 |    100% |           |
| src/viewport/admin/operations.py                        |      110 |       12 |       54 |       12 |     85% |46, 50, 70, 77, 92, 100, 115, 122, 129, 132, 141, 146 |
| src/viewport/admin/queries.py                           |      141 |       15 |       56 |       13 |     86% |35, 42-43, 91, 145, 149, 154, 156, 177, 179, 181, 186, 188, 190, 221 |
| src/viewport/admin/recovery.py                          |       81 |       11 |       30 |        6 |     83% |23, 25, 40-45, 53, 65, 70-\>76, 73 |
| src/viewport/admin/views.py                             |       86 |        5 |       44 |        8 |     90% |56, 71, 85-\>90, 92-\>94, 99, 112, 114 |
| src/viewport/api/\_\_init\_\_.py                        |        0 |        0 |        0 |        0 |    100% |           |
| src/viewport/api/appearance.py                          |       61 |        0 |       12 |        0 |    100% |           |
| src/viewport/api/auth.py                                |      125 |       11 |       24 |        4 |     90% |31, 35-36, 128, 132-133, 179-180, 185-187 |
| src/viewport/api/gallery.py                             |      249 |       13 |       66 |       10 |     92% |66-\>72, 130-\>134, 447, 449, 527-528, 541-543, 587, 596-\>599, 602, 606-607, 610, 639 |
| src/viewport/api/photo.py                               |      379 |       57 |      116 |       20 |     84% |79-80, 82-\>81, 105-108, 156, 296-302, 381-389, 411-412, 466-467, 493, 512-513, 524-527, 531-\>535, 533-\>535, 541-\>543, 547-548, 559, 563-\>556, 571-572, 583-585, 640-643, 697, 700, 707-709, 713, 716, 731-744, 771, 776, 779, 787-789 |
| src/viewport/api/project.py                             |      236 |       15 |       60 |       12 |     91% |160-\>163, 216, 230, 278, 279-\>286, 322, 431-432, 473, 477-478, 486-\>489, 520, 536, 551, 564, 568-569 |
| src/viewport/api/public.py                              |      306 |       12 |       74 |       11 |     94% |71-72, 80-81, 97, 104, 110-\>116, 118-\>exit, 125, 478, 491-492, 497-\>487, 521, 544 |
| src/viewport/api/selection.py                           |      422 |        5 |      134 |        8 |     98% |56-\>61, 146-\>148, 198-\>215, 277, 294, 406, 454, 795 |
| src/viewport/api/sharelink.py                           |      154 |        4 |       28 |        2 |     97% |225-226, 228, 266 |
| src/viewport/api/user.py                                |       55 |       10 |       18 |        6 |     78% |32, 56-57, 60-61, 63-64, 74-75, 86 |
| src/viewport/auth\_metrics.py                           |        7 |        0 |        0 |        0 |    100% |           |
| src/viewport/auth\_utils.py                             |       88 |        4 |       20 |        2 |     94% |34, 49, 71-72 |
| src/viewport/background\_tasks.py                       |      916 |      149 |      254 |       33 |     82% |125, 148-151, 239-240, 243-244, 253-254, 294, 296-\>299, 302-305, 341-343, 345-347, 422-426, 429-435, 440-444, 450, 455, 460-\>463, 567-\>570, 607-628, 652-662, 715-717, 743-750, 762-763, 772-782, 813-814, 818-822, 839-843, 869, 877, 879, 970-974, 979-980, 998, 1013-1026, 1033-1034, 1058-\>exit, 1069-1071, 1112-1120, 1122-\>1132, 1132-\>1135, 1155-1157, 1168-1170, 1276, 1286-1303, 1312-\>1338, 1320-1322, 1324-1331, 1339-\>1343, 1364-1366, 1388-\>1409, 1398, 1422-\>1438, 1481, 1485 |
| src/viewport/celery\_app.py                             |       23 |        1 |        6 |        2 |     90% |29, 58-\>67 |
| src/viewport/db\_metrics.py                             |       32 |        1 |        4 |        1 |     94% |        54 |
| src/viewport/dependencies.py                            |       50 |        3 |        4 |        1 |     93% | 47-48, 89 |
| src/viewport/downloads.py                               |       68 |        1 |       20 |        1 |     98% |        78 |
| src/viewport/filename\_utils.py                         |       52 |        4 |       20 |        4 |     89% |10, 64, 77, 82 |
| src/viewport/gallery\_constants.py                      |        4 |        0 |        0 |        0 |    100% |           |
| src/viewport/logger.py                                  |       24 |        4 |        4 |        0 |     86% |32-34, 38, 44 |
| src/viewport/logging\_config.py                         |       20 |        0 |        0 |        0 |    100% |           |
| src/viewport/main.py                                    |       90 |        2 |        2 |        1 |     97% |94-\>exit, 162, 168 |
| src/viewport/metrics.py                                 |       11 |        0 |        4 |        1 |     93% | 12-\>exit |
| src/viewport/models/\_\_init\_\_.py                     |       11 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/account\_cleanup.py                 |       10 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/admin\_event.py                     |       13 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/appearance\_template.py             |       18 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/db.py                               |       18 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/gallery.py                          |       83 |        0 |        2 |        0 |    100% |           |
| src/viewport/models/project.py                          |       26 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/refresh\_token\_session.py          |       20 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/sharelink.py                        |       34 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/sharelink\_analytics.py             |       23 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/sharelink\_selection.py             |       59 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/user.py                             |       23 |        0 |        0 |        0 |    100% |           |
| src/viewport/photo\_rotation.py                         |       21 |        1 |        6 |        1 |     93% |        18 |
| src/viewport/publication\_tasks.py                      |      118 |        3 |       30 |        1 |     97% |103-104, 125 |
| src/viewport/repositories/\_\_init\_\_.py               |        5 |        0 |        0 |        0 |    100% |           |
| src/viewport/repositories/appearance\_repository.py     |       20 |        0 |        0 |        0 |    100% |           |
| src/viewport/repositories/base\_repository.py           |       10 |        0 |        2 |        0 |    100% |           |
| src/viewport/repositories/downloads.py                  |      135 |        3 |       58 |        3 |     97% |28, 30, 32 |
| src/viewport/repositories/gallery\_repository.py        |      516 |       43 |      184 |       22 |     90% |45, 63, 96, 99, 105, 112-\>116, 321-322, 324-\>328, 332-339, 349-350, 376-377, 379-380, 423-446, 460-465, 501, 528-529, 730-\>728, 804-805, 837, 847-848, 939, 944, 949, 950-\>954, 954-\>959 |
| src/viewport/repositories/gallery\_stats.py             |       20 |        1 |        6 |        1 |     92% |        44 |
| src/viewport/repositories/photo\_query\_helpers.py      |       19 |        0 |        8 |        1 |     96% |   25-\>27 |
| src/viewport/repositories/project\_repository.py        |      398 |       30 |      142 |       24 |     90% |107, 160, 162-\>177, 175, 193, 195, 197, 199, 201, 203, 322, 333-335, 511-\>513, 513-\>516, 521-526, 530-\>532, 538-\>540, 545-557, 595, 610, 631, 673, 689, 819, 824, 825-\>828, 828-\>832 |
| src/viewport/repositories/query\_utils.py               |        5 |        0 |        0 |        0 |    100% |           |
| src/viewport/repositories/refresh\_token\_repository.py |       95 |        0 |       22 |        2 |     98% |228-\>230, 246-\>248 |
| src/viewport/repositories/selection\_repository.py      |      344 |        2 |       70 |        7 |     98% |154-\>159, 319, 408-\>410, 441-\>443, 568, 703-\>705, 726-\>728 |
| src/viewport/repositories/sharelink\_repository.py      |      212 |        6 |       44 |        5 |     96% |32, 279, 410-412, 435-\>437, 437-\>439, 460, 520-\>522 |
| src/viewport/repositories/sharelink\_scope\_filters.py  |       10 |        0 |        0 |        0 |    100% |           |
| src/viewport/repositories/user\_repository.py           |      103 |       29 |       30 |       11 |     67% |53, 59-61, 74, 77, 82-86, 92, 113, 117, 129, 133, 146, 155, 158-169 |
| src/viewport/rotation\_tasks.py                         |      138 |        9 |       44 |        8 |     91% |45-\>47, 49, 57, 97, 100, 141-\>145, 143-\>145, 146, 171-172, 190-191 |
| src/viewport/s3\_service.py                             |      466 |      134 |      110 |       16 |     72% |173, 225-\>228, 232, 234, 245-\>248, 281, 395-396, 410-416, 467, 474-\>478, 481, 495-\>499, 500, 503-\>488, 506-507, 512-515, 610-611, 730, 738, 744-760, 810-812, 824-837, 848-857, 871-883, 895-912, 926-933, 950-962, 987-1014, 1029-1040, 1053-1055, 1077-1094, 1106-1121, 1135-1155 |
| src/viewport/s3\_utils.py                               |      102 |       19 |       20 |        8 |     78% |60-61, 118-\>121, 122-\>124, 125, 175, 186-188, 204, 217-221, 242-243, 262-263, 277, 289 |
| src/viewport/schemas/appearance.py                      |       20 |        0 |        0 |        0 |    100% |           |
| src/viewport/schemas/auth.py                            |       36 |        0 |        2 |        0 |    100% |           |
| src/viewport/schemas/download.py                        |       15 |        0 |        0 |        0 |    100% |           |
| src/viewport/schemas/gallery.py                         |      144 |        1 |        6 |        1 |     99% |       137 |
| src/viewport/schemas/photo.py                           |      152 |        9 |       14 |        3 |     92% |101, 175, 192-194, 224-228 |
| src/viewport/schemas/project.py                         |      102 |        7 |       12 |        6 |     89% |30-31, 54, 66, 68, 80, 82 |
| src/viewport/schemas/public.py                          |       66 |        0 |        0 |        0 |    100% |           |
| src/viewport/schemas/selection.py                       |       57 |        2 |        6 |        2 |     94% |    25, 58 |
| src/viewport/schemas/sharelink.py                       |       80 |        4 |       22 |        4 |     92% |20, 22, 75, 79 |
| src/viewport/selection\_utils.py                        |       16 |        0 |        8 |        0 |    100% |           |
| src/viewport/services/\_\_init\_\_.py                   |        3 |        0 |        0 |        0 |    100% |           |
| src/viewport/services/account\_deletion.py              |       13 |        1 |        4 |        1 |     88% |        16 |
| src/viewport/services/appearance\_preview.py            |      121 |        2 |       54 |        3 |     97% |57, 135, 191-\>193 |
| src/viewport/services/auth\_rate\_limiter.py            |      276 |        0 |      100 |        1 |     99% | 398-\>402 |
| src/viewport/services/fixed\_window.py                  |       27 |        0 |        6 |        1 |     97% |   32-\>34 |
| src/viewport/services/presigned\_cache.py               |      161 |        0 |       40 |        2 |     99% |222-\>221, 339-\>exit |
| src/viewport/services/project\_presence.py              |       48 |        0 |       10 |        1 |     98% |   74-\>72 |
| src/viewport/services/redis\_service.py                 |      413 |       16 |       94 |       12 |     94% |178, 362, 365, 376, 383, 391-393, 399, 404-406, 478, 484, 498, 500, 533-\>exit, 606-\>604 |
| src/viewport/services/zip\_admission.py                 |      420 |       21 |      162 |       11 |     94% |76, 175-177, 269, 272, 278, 286-287, 309, 383, 423, 439, 441-443, 456, 465-466, 474-475 |
| src/viewport/services/zip\_admission\_script.py         |        1 |        0 |        0 |        0 |    100% |           |
| src/viewport/sharelink\_access.py                       |      152 |        0 |       50 |        0 |    100% |           |
| src/viewport/sharelink\_utils.py                        |       10 |        0 |        4 |        0 |    100% |           |
| src/viewport/storage\_metrics.py                        |       32 |        0 |        0 |        0 |    100% |           |
| src/viewport/task\_utils.py                             |       38 |        3 |        2 |        0 |     92% |     21-23 |
| src/viewport/thumbnail\_tasks.py                        |       19 |        0 |        4 |        0 |    100% |           |
| src/viewport/video\_metrics.py                          |       23 |        5 |        0 |        0 |     78% |52, 56, 64, 68-69 |
| src/viewport/worker\_metric\_store.py                   |       52 |       52 |        8 |        0 |      0% |      3-73 |
| src/viewport/worker\_metrics.py                         |       29 |       29 |        2 |        0 |      0% |      3-65 |
| src/viewport/zip\_http.py                               |      150 |        9 |       32 |        3 |     93% |88-89, 120-121, 155-156, 175, 183, 192 |
| src/viewport/zip\_metrics.py                            |       22 |        0 |        0 |        0 |    100% |           |
| src/viewport/zip\_storage.py                            |      125 |        6 |       30 |        7 |     92% |62, 93-\>95, 135, 137, 189, 191, 195 |
| src/viewport/zip\_stream.py                             |      316 |       10 |       82 |        4 |     96% |86-88, 183, 205-\>exit, 220-221, 228, 297, 389-390 |
| src/viewport/zip\_utils.py                              |       84 |        3 |       30 |        3 |     95% |68, 84, 136 |
| **TOTAL**                                               | **10323** |  **830** | **2684** |  **350** | **90%** |           |


## Setup coverage badge

Below are examples of the badges you can use in your main branch `README` file.

### Direct image

[![Coverage badge](https://raw.githubusercontent.com/SamuraJey/viewport/python-coverage-comment-action-data/badge.svg)](https://htmlpreview.github.io/?https://github.com/SamuraJey/viewport/blob/python-coverage-comment-action-data/htmlcov/index.html)

This is the one to use if your repository is private or if you don't want to customize anything.

### [Shields.io](https://shields.io) Json Endpoint

[![Coverage badge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/SamuraJey/viewport/python-coverage-comment-action-data/endpoint.json)](https://htmlpreview.github.io/?https://github.com/SamuraJey/viewport/blob/python-coverage-comment-action-data/htmlcov/index.html)

Using this one will allow you to [customize](https://shields.io/endpoint) the look of your badge.
It won't work with private repositories. It won't be refreshed more than once per five minutes.

### [Shields.io](https://shields.io) Dynamic Badge

[![Coverage badge](https://img.shields.io/badge/dynamic/json?color=brightgreen&label=coverage&query=%24.message&url=https%3A%2F%2Fraw.githubusercontent.com%2FSamuraJey%2Fviewport%2Fpython-coverage-comment-action-data%2Fendpoint.json)](https://htmlpreview.github.io/?https://github.com/SamuraJey/viewport/blob/python-coverage-comment-action-data/htmlcov/index.html)

This one will always be the same color. It won't work for private repos. I'm not even sure why we included it.

## What is that?

This branch is part of the
[python-coverage-comment-action](https://github.com/marketplace/actions/python-coverage-comment)
GitHub Action. All the files in this branch are automatically generated and may be
overwritten at any moment.