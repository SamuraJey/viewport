# Repository Coverage

[Full report](https://htmlpreview.github.io/?https://github.com/SamuraJey/viewport/blob/python-coverage-comment-action-data/htmlcov/index.html)

| Name                                                    |    Stmts |     Miss |   Branch |   BrPart |   Cover |   Missing |
|-------------------------------------------------------- | -------: | -------: | -------: | -------: | ------: | --------: |
| src/viewport/\_\_init\_\_.py                            |        0 |        0 |        0 |        0 |    100% |           |
| src/viewport/admin/\_\_init\_\_.py                      |        4 |        0 |        0 |        0 |    100% |           |
| src/viewport/admin/application.py                       |       16 |        1 |        4 |        2 |     85% |20, 31-\>33 |
| src/viewport/admin/auth.py                              |       65 |       24 |       14 |        5 |     58% |33, 38-46, 51-52, 64-65, 71, 74, 84-85, 93-94, 100-106 |
| src/viewport/admin/views.py                             |       74 |        0 |        0 |        0 |    100% |           |
| src/viewport/api/\_\_init\_\_.py                        |        0 |        0 |        0 |        0 |    100% |           |
| src/viewport/api/appearance.py                          |       61 |        0 |       12 |        0 |    100% |           |
| src/viewport/api/auth.py                                |      125 |       11 |       24 |        4 |     90% |31, 35-36, 128, 132-133, 179-180, 185-187 |
| src/viewport/api/gallery.py                             |      254 |       12 |       66 |        9 |     93% |65-\>71, 129-\>133, 419, 503-504, 517-519, 563, 572-\>575, 578, 582-583, 586, 615 |
| src/viewport/api/photo.py                               |      398 |       76 |      130 |       24 |     80% |60-\>64, 85-86, 88-\>87, 111-114, 162, 175, 304-310, 317, 393-402, 415-436, 438, 479-489, 514, 533-534, 545-548, 552-\>556, 554-\>556, 562-\>564, 568-569, 580, 584-\>577, 592-593, 604-606, 661-664, 718, 721, 728-730, 734, 737, 752-765, 792, 797, 800, 808-810 |
| src/viewport/api/project.py                             |      236 |       15 |       60 |       12 |     91% |160-\>163, 216, 230, 278, 279-\>286, 322, 431-432, 473, 477-478, 486-\>489, 520, 536, 551, 564, 568-569 |
| src/viewport/api/public.py                              |      310 |       11 |       78 |       10 |     95% |56-57, 65-66, 82, 89, 95-\>101, 103-\>exit, 110, 477, 490-491, 496-\>486, 531 |
| src/viewport/api/selection.py                           |      422 |        5 |      134 |        8 |     98% |56-\>61, 146-\>148, 198-\>215, 277, 294, 406, 454, 795 |
| src/viewport/api/sharelink.py                           |      154 |        4 |       28 |        2 |     97% |225-226, 228, 266 |
| src/viewport/api/user.py                                |       45 |        9 |       14 |        5 |     76% |30, 54-55, 58-59, 61-62, 72-73 |
| src/viewport/auth\_metrics.py                           |        7 |        0 |        0 |        0 |    100% |           |
| src/viewport/auth\_utils.py                             |       70 |        4 |       18 |        2 |     93% |33, 48, 70-71 |
| src/viewport/background\_tasks.py                       |      843 |      200 |      228 |       28 |     74% |109, 132-135, 142-144, 219-220, 223-224, 232-233, 267-268, 273, 275-\>278, 280-283, 317-319, 321-324, 399-403, 406-412, 417-421, 427, 432, 437-\>440, 540-\>543, 580-601, 617-634, 652-654, 660-662, 671-678, 690-691, 700-710, 741-742, 746-750, 766-770, 796, 804, 806, 897-901, 907-909, 927, 942-954, 961-962, 990-1044, 1063-1119, 1133-1135, 1146-1148, 1250, 1260-1277, 1286-\>1312, 1294-1296, 1298-1305, 1359-\>1375, 1420-\>1417, 1444-\>1438 |
| src/viewport/celery\_app.py                             |       20 |        0 |        4 |        1 |     96% |   55-\>64 |
| src/viewport/db\_metrics.py                             |       32 |        1 |        4 |        1 |     94% |        53 |
| src/viewport/dependencies.py                            |       43 |        1 |        4 |        1 |     96% |        78 |
| src/viewport/downloads.py                               |       57 |        0 |       16 |        0 |    100% |           |
| src/viewport/filename\_utils.py                         |       46 |        2 |       18 |        2 |     94% |    67, 72 |
| src/viewport/gallery\_constants.py                      |        4 |        0 |        0 |        0 |    100% |           |
| src/viewport/logger.py                                  |       24 |        4 |        4 |        0 |     86% |32-34, 38, 44 |
| src/viewport/logging\_config.py                         |       20 |        0 |        0 |        0 |    100% |           |
| src/viewport/main.py                                    |       89 |        2 |        2 |        1 |     97% |89-\>exit, 164, 170 |
| src/viewport/metrics.py                                 |        3 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/\_\_init\_\_.py                     |        9 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/appearance\_template.py             |       18 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/db.py                               |       18 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/gallery.py                          |       81 |        0 |        2 |        0 |    100% |           |
| src/viewport/models/project.py                          |       26 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/refresh\_token\_session.py          |       20 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/sharelink.py                        |       34 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/sharelink\_analytics.py             |       23 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/sharelink\_selection.py             |       59 |        0 |        0 |        0 |    100% |           |
| src/viewport/models/user.py                             |       23 |        0 |        0 |        0 |    100% |           |
| src/viewport/photo\_rotation.py                         |       17 |        1 |        6 |        1 |     91% |        15 |
| src/viewport/publication\_tasks.py                      |      118 |        3 |       30 |        1 |     97% |103-104, 125 |
| src/viewport/repositories/\_\_init\_\_.py               |        5 |        0 |        0 |        0 |    100% |           |
| src/viewport/repositories/appearance\_repository.py     |       20 |        0 |        0 |        0 |    100% |           |
| src/viewport/repositories/base\_repository.py           |       10 |        0 |        2 |        0 |    100% |           |
| src/viewport/repositories/gallery\_repository.py        |      521 |       43 |      182 |       22 |     90% |45, 63, 96, 99, 105, 112-\>116, 321-322, 324-\>328, 332-339, 349-350, 376-377, 379-380, 423-446, 460-465, 501, 528-529, 729-\>727, 812-813, 845, 855-856, 947, 952, 957, 958-\>962, 962-\>967 |
| src/viewport/repositories/gallery\_stats.py             |       20 |        1 |        6 |        1 |     92% |        44 |
| src/viewport/repositories/photo\_query\_helpers.py      |       19 |        0 |        8 |        1 |     96% |   25-\>27 |
| src/viewport/repositories/project\_repository.py        |      396 |       31 |      142 |       25 |     89% |106, 159, 161-\>176, 174, 192, 194, 196, 198, 200, 202, 321, 332-334, 510-\>512, 512-\>515, 520-525, 529-\>531, 537-\>539, 544-556, 594, 609, 630, 672, 695, 754, 837, 842, 843-\>846, 846-\>850 |
| src/viewport/repositories/query\_utils.py               |        5 |        0 |        0 |        0 |    100% |           |
| src/viewport/repositories/refresh\_token\_repository.py |       95 |        0 |       22 |        2 |     98% |228-\>230, 246-\>248 |
| src/viewport/repositories/selection\_repository.py      |      344 |        2 |       70 |        7 |     98% |154-\>159, 319, 408-\>410, 441-\>443, 568, 703-\>705, 726-\>728 |
| src/viewport/repositories/sharelink\_repository.py      |      212 |        5 |       44 |        3 |     97% |32, 279, 410-412, 435-\>437, 520-\>522 |
| src/viewport/repositories/sharelink\_scope\_filters.py  |       10 |        0 |        0 |        0 |    100% |           |
| src/viewport/repositories/user\_repository.py           |      105 |       31 |       30 |       11 |     67% |36, 42-44, 57, 60, 65-69, 74, 87-88, 104, 116, 120, 133, 142, 145-174 |
| src/viewport/rotation\_tasks.py                         |      133 |        9 |       40 |        6 |     91% |44-\>46, 48, 56, 96, 99, 140, 165-166, 184-185 |
| src/viewport/s3\_service.py                             |      446 |      160 |      108 |        9 |     64% |165, 216-\>219, 223, 225, 236-\>239, 272, 385-386, 400-406, 443-500, 576-577, 594-595, 712, 719, 725-740, 790-792, 804-817, 828-837, 851-863, 875-892, 906-913, 930-942, 967-994, 1009-1020, 1033-1035, 1057-1074, 1086-1101, 1115-1135 |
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
| src/viewport/services/appearance\_preview.py            |      121 |        2 |       54 |        3 |     97% |57, 135, 191-\>193 |
| src/viewport/services/auth\_rate\_limiter.py            |      301 |        0 |      108 |        1 |     99% | 430-\>434 |
| src/viewport/services/presigned\_cache.py               |      144 |        0 |       32 |        2 |     99% |214-\>213, 319-\>exit |
| src/viewport/services/project\_presence.py              |       48 |        0 |       10 |        1 |     98% |   74-\>72 |
| src/viewport/services/redis\_service.py                 |      330 |       15 |       68 |        6 |     95% |234-\>239, 325, 328, 337-341, 347, 354-356, 362, 366-368, 504-\>502 |
| src/viewport/sharelink\_access.py                       |      152 |        0 |       50 |        0 |    100% |           |
| src/viewport/sharelink\_utils.py                        |       10 |        0 |        4 |        0 |    100% |           |
| src/viewport/task\_utils.py                             |       38 |        3 |        2 |        0 |     92% |     21-23 |
| src/viewport/thumbnail\_tasks.py                        |       15 |        0 |        2 |        0 |    100% |           |
| src/viewport/video\_metrics.py                          |       27 |       10 |        2 |        0 |     59% |54-57, 61, 65, 69, 73, 77-78 |
| src/viewport/zip\_utils.py                              |       71 |        4 |       26 |        4 |     92% |68, 84, 97, 118 |
| **TOTAL**                                               | **8259** |  **744** | **2002** |  **247** | **89%** |           |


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