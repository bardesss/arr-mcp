# Changelog

## [2.16.0](https://github.com/bardesss/arr-mcp/compare/v2.15.0...v2.16.0) (2027-01-02)


### Features

* show the inner cause of an error in get_stack_health logs ([#869](https://github.com/bardesss/arr-mcp/issues/869)) ([95bfa1b](https://github.com/bardesss/arr-mcp/commit/95bfa1beb72996d924410552f4efd45bb22f96d2)), refs [#865](https://github.com/bardesss/arr-mcp/issues/865)


### Bug Fixes

* stop reading a development build's commit hash as its version ([#867](https://github.com/bardesss/arr-mcp/issues/867)) ([6015175](https://github.com/bardesss/arr-mcp/commit/6015175851e6055665f199228a4953e3b90ddd8c)), refs [#866](https://github.com/bardesss/arr-mcp/issues/866)

## [2.15.0](https://github.com/bardesss/arr-mcp/compare/v2.14.1...v2.15.0) (2027-01-01)


### Features

* add incremental add_tags and remove_tags to update_media ([#862](https://github.com/bardesss/arr-mcp/issues/862)) ([f637655](https://github.com/bardesss/arr-mcp/commit/f6376553147f935bcfb78194af7161af02382f60))
* filter get_releases by name and quality, and reuse the search ([#863](https://github.com/bardesss/arr-mcp/issues/863)) ([bef2fb1](https://github.com/bardesss/arr-mcp/commit/bef2fb141d396b0fb37277d9aa4182cf954d2b52)), refs [#860](https://github.com/bardesss/arr-mcp/issues/860)
* say what a discovered title is in search_media ([#864](https://github.com/bardesss/arr-mcp/issues/864)) ([1ed7a88](https://github.com/bardesss/arr-mcp/commit/1ed7a886aa3ed63b9e37ba69ae2d5085ab034caf)), refs [#861](https://github.com/bardesss/arr-mcp/issues/861)


### Bug Fixes

* **deps:** bump hono from 4.13.28 to 5.0.6 ([#858](https://github.com/bardesss/arr-mcp/issues/858)) ([8b4a869](https://github.com/bardesss/arr-mcp/commit/8b4a8698e0de9a568385ee37d6df45e4a903af05))
* **deps:** bump node from 54f84b4 to fc3d17e ([#855](https://github.com/bardesss/arr-mcp/issues/855)) ([35152ed](https://github.com/bardesss/arr-mcp/commit/35152ed240b502265985d37cda0525fa7b192238))
* **deps:** bump the non-major group with 7 updates ([#857](https://github.com/bardesss/arr-mcp/issues/857)) ([5088451](https://github.com/bardesss/arr-mcp/commit/508845185bbacdcf1410a4e790db9500cade20e8))

## [2.14.1](https://github.com/bardesss/arr-mcp/compare/v2.14.0...v2.14.1) (2026-12-31)


### Bug Fixes

* say that turning monitoring on starts no search ([#853](https://github.com/bardesss/arr-mcp/issues/853)) ([9cbc1e0](https://github.com/bardesss/arr-mcp/commit/9cbc1e0f2b05b39edaad8376e457678c3b8050b6))

## [2.14.0](https://github.com/bardesss/arr-mcp/compare/v2.13.0...v2.14.0) (2026-12-30)


### Features

* choose the film by TMDB id in fix_metadata ([#849](https://github.com/bardesss/arr-mcp/issues/849)) ([b9b8680](https://github.com/bardesss/arr-mcp/commit/b9b8680af900433744412d38f4e14719adc9ce83)), closes [#844](https://github.com/bardesss/arr-mcp/issues/844)


### Bug Fixes

* flag a film Radarr has under another TMDB id ([#847](https://github.com/bardesss/arr-mcp/issues/847)) ([6491d20](https://github.com/bardesss/arr-mcp/commit/6491d207b9574a1e6245402446ee9cef07dd4b4f))

## [2.13.0](https://github.com/bardesss/arr-mcp/compare/v2.12.0...v2.13.0) (2026-12-29)


### Features

* mark a bad release as failed, recheck and reannounce torrents ([#837](https://github.com/bardesss/arr-mcp/issues/837)) ([13c529b](https://github.com/bardesss/arr-mcp/commit/13c529b057efb69f123175ab9fc33dbf6c3b7d68)), closes [#825](https://github.com/bardesss/arr-mcp/issues/825)
* name the current tags and create missing ones in update_media ([#828](https://github.com/bardesss/arr-mcp/issues/828)) ([5d74a6d](https://github.com/bardesss/arr-mcp/commit/5d74a6d458181b289cb0387b7afb77fd54dd9ba1)), closes [#823](https://github.com/bardesss/arr-mcp/issues/823) [#826](https://github.com/bardesss/arr-mcp/issues/826)
* show custom format scores and profile limits ([#831](https://github.com/bardesss/arr-mcp/issues/831)) ([d4f5c21](https://github.com/bardesss/arr-mcp/commit/d4f5c21b6233f2b772ec3c0af365d4b82c5b4f52))
* show the recorded custom format score in get_history ([#835](https://github.com/bardesss/arr-mcp/issues/835)) ([6b94074](https://github.com/bardesss/arr-mcp/commit/6b9407454c4f8d5ef7546226466f7da62c414249)), closes [#824](https://github.com/bardesss/arr-mcp/issues/824)


### Bug Fixes

* correct transcode, household play and confirm token edge cases ([#820](https://github.com/bardesss/arr-mcp/issues/820)) ([cde9b56](https://github.com/bardesss/arr-mcp/commit/cde9b56ac01cae95e35815ca4663c7267c246f1b))
* cut keys after an escaped separator or a space in a URL ([#840](https://github.com/bardesss/arr-mcp/issues/840)) ([22f31b7](https://github.com/bardesss/arr-mcp/commit/22f31b7cb218341d3cf32b8a97094d4e69d616b5)), closes [#839](https://github.com/bardesss/arr-mcp/issues/839)
* cut keys from URLs in service messages ([#833](https://github.com/bardesss/arr-mcp/issues/833)) ([e4c475b](https://github.com/bardesss/arr-mcp/commit/e4c475b5450b2dc5ec7b3e7ce24b1e9c9c313e4b)), closes [#821](https://github.com/bardesss/arr-mcp/issues/821)
* cut tracker passkeys from announce URLs in service messages ([#836](https://github.com/bardesss/arr-mcp/issues/836)) ([6ee94ff](https://github.com/bardesss/arr-mcp/commit/6ee94ffd90c78feb454fb6f4d8f09998b88beffb)), closes [#832](https://github.com/bardesss/arr-mcp/issues/832)
* replace device names and health messages when capturing fixtures ([#834](https://github.com/bardesss/arr-mcp/issues/834)) ([ee98436](https://github.com/bardesss/arr-mcp/commit/ee98436c1336901db602470f5d08876a3308e7d4)), closes [#830](https://github.com/bardesss/arr-mcp/issues/830)
* replace indexer, client and server names in the captured fixtures ([#829](https://github.com/bardesss/arr-mcp/issues/829)) ([f35cf5a](https://github.com/bardesss/arr-mcp/commit/f35cf5abccec1f72a41c4ad08c6a253990d00935)), closes [#822](https://github.com/bardesss/arr-mcp/issues/822)

## [2.12.0](https://github.com/bardesss/arr-mcp/compare/v2.11.4...v2.12.0) (2026-12-29)


### Features

* add a read-only Tdarr adapter ([#809](https://github.com/bardesss/arr-mcp/issues/809)) ([382b76e](https://github.com/bardesss/arr-mcp/commit/382b76ee7a5d62e2c5a55751ee94cad2a74544eb))

## [2.11.4](https://github.com/bardesss/arr-mcp/compare/v2.11.3...v2.11.4) (2026-12-26)


### Bug Fixes

* keep the artist on minimal album results in search_media ([#778](https://github.com/bardesss/arr-mcp/issues/778)) ([e5efa29](https://github.com/bardesss/arr-mcp/commit/e5efa29dd8fa1b8d456348f77eecc50f4d0f5206))

## [2.11.3](https://github.com/bardesss/arr-mcp/compare/v2.11.2...v2.11.3) (2026-12-26)


### Bug Fixes

* **dispatcharr:** support 0.35 and name two new refresh failures ([#810](https://github.com/bardesss/arr-mcp/issues/810)) ([65e5bfc](https://github.com/bardesss/arr-mcp/commit/65e5bfc0dc66435de8877d78ebe418c24410bbf1))

## [2.11.2](https://github.com/bardesss/arr-mcp/compare/v2.11.1...v2.11.2) (2026-12-25)


### Bug Fixes

* keep media cards readable in dark mode iframes ([#806](https://github.com/bardesss/arr-mcp/issues/806)) ([9feca91](https://github.com/bardesss/arr-mcp/commit/9feca9176881127849f821e8bd1d9e0b91098d83))

## [2.11.1](https://github.com/bardesss/arr-mcp/compare/v2.11.0...v2.11.1) (2026-12-23)


### Bug Fixes

* **deps:** bump hono from 4.13.23 to 4.13.28 ([#803](https://github.com/bardesss/arr-mcp/issues/803)) ([0b77606](https://github.com/bardesss/arr-mcp/commit/0b77606f5a7db70e2b375bab2c1cb21e768239f5))

## [2.11.0](https://github.com/bardesss/arr-mcp/compare/v2.10.0...v2.11.0) (2026-12-21)


### Features

* count every Plex user's plays when Tracearr is configured ([#795](https://github.com/bardesss/arr-mcp/issues/795)) ([5082bcb](https://github.com/bardesss/arr-mcp/commit/5082bcbcecb7bc9948529619457021bd1e45c935)), closes [#788](https://github.com/bardesss/arr-mcp/issues/788)


### Bug Fixes

* mark Cleanuparr's history total as an upper bound when a read stops early ([#792](https://github.com/bardesss/arr-mcp/issues/792)) ([4010a78](https://github.com/bardesss/arr-mcp/commit/4010a78933d0e96e062d7d5c4425f4b61720be69))

## [2.10.0](https://github.com/bardesss/arr-mcp/compare/v2.9.0...v2.10.0) (2026-12-19)


### Features

* add a read-only Tracearr adapter ([#786](https://github.com/bardesss/arr-mcp/issues/786)) ([b82b2f0](https://github.com/bardesss/arr-mcp/commit/b82b2f009ada8acc09583c8b6df177b6f9bd0a20))
* say what nobody in the household played ([#789](https://github.com/bardesss/arr-mcp/issues/789)) ([8389ebb](https://github.com/bardesss/arr-mcp/commit/8389ebb2503a6c53f42ef4210db86b9fbc53e48d))
* show play method and transcode reasons in get_playback ([#784](https://github.com/bardesss/arr-mcp/issues/784)) ([373e998](https://github.com/bardesss/arr-mcp/commit/373e9989d28763338bba0f5e3d477d923bcf47e4))
* show what transcoded and why in get_playback ([#787](https://github.com/bardesss/arr-mcp/issues/787)) ([3350b0d](https://github.com/bardesss/arr-mcp/commit/3350b0d63f3848dc1e2079b52eff5ac144ba97cf))


### Bug Fixes

* point to the page each service keeps its API key on ([#791](https://github.com/bardesss/arr-mcp/issues/791)) ([68b226d](https://github.com/bardesss/arr-mcp/commit/68b226d7df1704a8b3a6d06c3d3e8142833d8937))

## [2.9.0](https://github.com/bardesss/arr-mcp/compare/v2.8.1...v2.9.0) (2026-12-15)


### Features

* find a Lidarr album by title with search_media kind album ([#772](https://github.com/bardesss/arr-mcp/issues/772)) ([a81c9a4](https://github.com/bardesss/arr-mcp/commit/a81c9a42fcdf62c3a885d5999c0e565daa280f28))


### Bug Fixes

* **config:** keep long lines whole when saving config.yaml ([#775](https://github.com/bardesss/arr-mcp/issues/775)) ([3a81689](https://github.com/bardesss/arr-mcp/commit/3a8168910ef017e3f023ab5fbd59cce8251434d3)), closes [#773](https://github.com/bardesss/arr-mcp/issues/773)
* **core:** retry a rename Windows refuses for a moment ([#777](https://github.com/bardesss/arr-mcp/issues/777)) ([5f47312](https://github.com/bardesss/arr-mcp/commit/5f473124720df702c8a03b938c04281f5e75a5be)), closes [#774](https://github.com/bardesss/arr-mcp/issues/774)

## [2.8.1](https://github.com/bardesss/arr-mcp/compare/v2.8.0...v2.8.1) (2026-12-07)


### Bug Fixes

* **playback:** fold a title-less play row onto the row the item had ([#760](https://github.com/bardesss/arr-mcp/issues/760)) ([22e894b](https://github.com/bardesss/arr-mcp/commit/22e894bc034b795f1dee2a9bc5570c8165ae69f8)), closes [#749](https://github.com/bardesss/arr-mcp/issues/749)
* **playback:** fold the rows a store kept twice for one play ([#763](https://github.com/bardesss/arr-mcp/issues/763)) ([7e13b4d](https://github.com/bardesss/arr-mcp/commit/7e13b4d898eb0919d6f9da21439ba3f10e497327)), closes [#761](https://github.com/bardesss/arr-mcp/issues/761)

## [2.8.0](https://github.com/bardesss/arr-mcp/compare/v2.7.4...v2.8.0) (2026-12-07)


### Features

* **plex:** expose the user's own userRating ([#754](https://github.com/bardesss/arr-mcp/issues/754)) ([a55e2d9](https://github.com/bardesss/arr-mcp/commit/a55e2d9a87ec96bbf3d7c65683f29833671801be))


### Bug Fixes

* **ui:** say why an add was refused, in the dialog it is about ([#759](https://github.com/bardesss/arr-mcp/issues/759)) ([d860cd0](https://github.com/bardesss/arr-mcp/commit/d860cd0b14c10a4043b894f6a1ad86e5d674d116))

## [2.7.4](https://github.com/bardesss/arr-mcp/compare/v2.7.3...v2.7.4) (2026-12-04)


### Bug Fixes

* **tools:** bound the ids inclusively so a bridge cannot break the tool list ([#751](https://github.com/bardesss/arr-mcp/issues/751)) ([615a932](https://github.com/bardesss/arr-mcp/commit/615a93263e7970224d1287d913c5f88232dd6b0b))

## [2.7.3](https://github.com/bardesss/arr-mcp/compare/v2.7.2...v2.7.3) (2026-12-02)


### Bug Fixes

* **playback:** fold a deleted Plex episode whose history row lost its title ([#744](https://github.com/bardesss/arr-mcp/issues/744)) ([b63c530](https://github.com/bardesss/arr-mcp/commit/b63c530249f9b8fe294b3f6fb964e2a756a5d92f))

## [2.7.2](https://github.com/bardesss/arr-mcp/compare/v2.7.1...v2.7.2) (2026-12-02)


### Bug Fixes

* **tools:** import a mapped file the *arr cannot judge ([#745](https://github.com/bardesss/arr-mcp/issues/745)) ([0b3d2d8](https://github.com/bardesss/arr-mcp/commit/0b3d2d8c6b08544c4731e43a23fc3413cc5342b0))

## [2.7.1](https://github.com/bardesss/arr-mcp/compare/v2.7.0...v2.7.1) (2026-12-01)


### Bug Fixes

* **deps:** bump the non-major group with 9 updates ([#737](https://github.com/bardesss/arr-mcp/issues/737)) ([86adbba](https://github.com/bardesss/arr-mcp/commit/86adbba40992b234a0fdc778f18d24d43887374b))
* **tools:** keep a field a call must pass in the advertised schema ([#738](https://github.com/bardesss/arr-mcp/issues/738)) ([1e85824](https://github.com/bardesss/arr-mcp/commit/1e8582448351047637cf35bfd973c1301442baf1)), closes [#733](https://github.com/bardesss/arr-mcp/issues/733)

## [2.7.0](https://github.com/bardesss/arr-mcp/compare/v2.6.1...v2.7.0) (2026-11-30)


### Features

* **library:** filter and show *arr tags per instance ([#730](https://github.com/bardesss/arr-mcp/issues/730)) ([d5d6610](https://github.com/bardesss/arr-mcp/commit/d5d66103b7c8e7ac535202928d24fd6bc7a1efa7))


### Bug Fixes

* **apps:** read the UI capability from experimental as well ([#728](https://github.com/bardesss/arr-mcp/issues/728)) ([6fdcf64](https://github.com/bardesss/arr-mcp/commit/6fdcf6448455462a0c24c818db677f2bd8d05835)), closes [#726](https://github.com/bardesss/arr-mcp/issues/726)

## [2.6.1](https://github.com/bardesss/arr-mcp/compare/v2.6.0...v2.6.1) (2026-11-29)


### Bug Fixes

* **suggestarr:** act on the review notes from [#715](https://github.com/bardesss/arr-mcp/issues/715) ([#724](https://github.com/bardesss/arr-mcp/issues/724)) ([24ae089](https://github.com/bardesss/arr-mcp/commit/24ae0894d782ee10e349ee3b0599f2b52597ea3f))

## [2.6.0](https://github.com/bardesss/arr-mcp/compare/v2.5.0...v2.6.0) (2026-11-28)


### Features

* **playback:** record Plex plays from Plex webhooks, music opt-in ([#721](https://github.com/bardesss/arr-mcp/issues/721)) ([be0c44f](https://github.com/bardesss/arr-mcp/commit/be0c44f39447c854fec31701b672fa0bf21a91bb))

## [2.5.0](https://github.com/bardesss/arr-mcp/compare/v2.4.0...v2.5.0) (2026-11-28)


### Features

* add a read-only Maintainerr adapter ([#714](https://github.com/bardesss/arr-mcp/issues/714)) ([0264f50](https://github.com/bardesss/arr-mcp/commit/0264f50411e65571a29ee9a3726c663af5ce38b6))
* add SuggestArr adapter (read-only) ([#715](https://github.com/bardesss/arr-mcp/issues/715)) ([78808cf](https://github.com/bardesss/arr-mcp/commit/78808cf03227d700af66d07dd8f906df1464b81d))
* **deluge:** add Deluge as a torrent client ([#713](https://github.com/bardesss/arr-mcp/issues/713)) ([8375573](https://github.com/bardesss/arr-mcp/commit/8375573cb2b969cdd9fd7a04ec7378f09ebd9d1b))


### Bug Fixes

* **transmission:** refuse a limit matching the turtle cap, rather than calling it set ([#718](https://github.com/bardesss/arr-mcp/issues/718)) ([c9504ee](https://github.com/bardesss/arr-mcp/commit/c9504ee64b19d05fa2a5fb77175664b321601578))

## [2.4.0](https://github.com/bardesss/arr-mcp/compare/v2.3.2...v2.4.0) (2026-11-22)


### Features

* **discover:** exclude owned and watched titles, and rank the dataset by weighted rating ([#706](https://github.com/bardesss/arr-mcp/issues/706)) ([67f6491](https://github.com/bardesss/arr-mcp/commit/67f64910a5c02d5e5a520537ed5fe059a4cfd57d)), closes [#693](https://github.com/bardesss/arr-mcp/issues/693)
* **emby:** add Emby as a media server, sharing the Jellyfin adapter ([#707](https://github.com/bardesss/arr-mcp/issues/707)) ([87bd0cd](https://github.com/bardesss/arr-mcp/commit/87bd0cd2e306418a6e3ba4280ab29d71fe333231))
* **playback:** record finished Jellyfin plays from the Webhook plugin, music opt-in ([#711](https://github.com/bardesss/arr-mcp/issues/711)) ([a5d840f](https://github.com/bardesss/arr-mcp/commit/a5d840fe87a724bed44694d614436f56c159a6bd))


### Bug Fixes

* **emby:** look each activity-log user up once, and name no single server in set_watched's missing-server error ([#710](https://github.com/bardesss/arr-mcp/issues/710)) ([1c16afe](https://github.com/bardesss/arr-mcp/commit/1c16afe147d1464761e2124eed5ff7b1ba290dc3))
* **playback:** retry a failed catch-up, index plays by title, and keep stored rows when a full read is cut short ([#709](https://github.com/bardesss/arr-mcp/issues/709)) ([00233d1](https://github.com/bardesss/arr-mcp/commit/00233d109c7cbfa7bef350adf8fab2abe2cde022))

## [2.3.2](https://github.com/bardesss/arr-mcp/compare/v2.3.1...v2.3.2) (2026-11-21)


### Bug Fixes

* **playback:** read Plex's whole history once, keep deleted films' years, and leave music out of the play store ([#704](https://github.com/bardesss/arr-mcp/issues/704)) ([9cab70e](https://github.com/bardesss/arr-mcp/commit/9cab70e769f11dcdcb42bd569a10fb09c1eb7c3f))

## [2.3.1](https://github.com/bardesss/arr-mcp/compare/v2.3.0...v2.3.1) (2026-11-17)


### Performance Improvements

* **queue:** share SABnzbd's history read while it shows post-processing, and smaller follow-ups ([#700](https://github.com/bardesss/arr-mcp/issues/700)) ([b7eabb3](https://github.com/bardesss/arr-mcp/commit/b7eabb397e025650e300a1cd3f8ddeaf0a099abc))

## [2.3.0](https://github.com/bardesss/arr-mcp/compare/v2.2.2...v2.3.0) (2026-11-17)


### Features

* **playback:** keep every play in a local store so history outlives the server ([#697](https://github.com/bardesss/arr-mcp/issues/697)) ([9704fb8](https://github.com/bardesss/arr-mcp/commit/9704fb8f54c50b1710aaeacd07ce7f35dc9fe1c5))

## [2.2.2](https://github.com/bardesss/arr-mcp/compare/v2.2.1...v2.2.2) (2026-11-17)


### Bug Fixes

* **releases:** preserve long release identifiers ([#692](https://github.com/bardesss/arr-mcp/issues/692)) ([eef8083](https://github.com/bardesss/arr-mcp/commit/eef80836069830840919d6c2655742b61665503d))

## [2.2.1](https://github.com/bardesss/arr-mcp/compare/v2.2.0...v2.2.1) (2026-11-16)


### Bug Fixes

* keep a SIGTERM caught while startup swaps the signal handlers ([#690](https://github.com/bardesss/arr-mcp/issues/690)) ([2c75eaf](https://github.com/bardesss/arr-mcp/commit/2c75eaff7f8c178d20f93ef60d70a927bd97cfb8))
* **queue:** read SABnzbd's wait from its switch and history, and NZBGet's post-processing after a retry ([#689](https://github.com/bardesss/arr-mcp/issues/689)) ([04024e8](https://github.com/bardesss/arr-mcp/commit/04024e80e860ff10489493cd490b4b6bad0bc597))

## [2.2.0](https://github.com/bardesss/arr-mcp/compare/v2.1.0...v2.2.0) (2026-11-15)


### Features

* **ui:** give the Access page one shape ([#686](https://github.com/bardesss/arr-mcp/issues/686)) ([031302f](https://github.com/bardesss/arr-mcp/commit/031302f44278912a62fb63105f5a9b7797b59e6a))


### Bug Fixes

* name SABnzbd's post-processing wait in retry_download, and smaller follow-ups ([#685](https://github.com/bardesss/arr-mcp/issues/685)) ([83cd526](https://github.com/bardesss/arr-mcp/commit/83cd5264ab3e1dce76e64b346014c8cc06dbf295))

## [2.1.0](https://github.com/bardesss/arr-mcp/compare/v2.0.0...v2.1.0) (2026-11-15)


### Features

* **ui:** render the dashboard before the services answer ([#684](https://github.com/bardesss/arr-mcp/issues/684)) ([b676965](https://github.com/bardesss/arr-mcp/commit/b676965606de025afa86c4897b04543eb5bae7ee))


### Bug Fixes

* **ui:** group Shelfmark with the downloaders on the dashboard ([#680](https://github.com/bardesss/arr-mcp/issues/680)) ([fdc2b33](https://github.com/bardesss/arr-mcp/commit/fdc2b331b1a82008e0da9dc2ef84ff200f344818))
* **ui:** keep the side menu in view while a long page scrolls ([#682](https://github.com/bardesss/arr-mcp/issues/682)) ([fb250ee](https://github.com/bardesss/arr-mcp/commit/fb250eea59b92376ef66cc370ca417318395a311))

## [2.0.0](https://github.com/bardesss/arr-mcp/compare/v1.84.0...v2.0.0) (2026-11-15)


### ⚠ BREAKING CHANGES

* **queue:** remove_queue_item with orphaned: true now lists the orphaned import-blocked downloads and removes nothing; remove each row with remove_queue_item and its id. remove_from_client and blocklist are refused with orphaned.
* **config:** a config.yaml with a top-level key arr-mcp does not know no longer starts normally. The server serves the repair page with `Unrecognized top-level key "<key>"` (plus `did you mean <key>?` when a known key is close). Rename the key to the one meant, or remove it.
* **tools:** these tools and parameters are removed. Each one names its replacement.
    - `stack_health` and `diagnose`: use `get_stack_health` and `diagnose_media`, which take the same arguments. Their `arr://docs/stack_health` and `arr://docs/diagnose` pages are gone too.
    - `lookup_media`: use `search_media` with `source: "discover"`.
    - `clean_queue`: use `remove_queue_item` with `orphaned: true` to list the rows, then remove each one by its `id`.
    - `trigger_scan` actions `import`, `remap` and `postprocess`, its `download_id`, `reassignments` and `mapping` parameters, `bookdrop` with an `id`, and `service: "nzbget"`: use `import_download`. `bookdrop` without an `id` still rescans the Bookdrop.
    - `update_media` on Grimmory (`service: "grimmory"`, `title`, `authors`, `series`, `series_number`, `lock_fields`, `unlock_fields`): use `update_book`.
    - `set_monitoring` at artist level (`level: "artist"`, `artists`, `monitor_new_items`): use `update_media`, with one artist `id` per call, or no `id` for every artist.
    - `manage_indexer` `action: "delete"`: use `delete_indexer`.
    - `get_stack_health` `options` at `detail: "full"`: use `get_instance_options`.
    - `blocklist_media` `tmdb_id`: use `id`, which is now required.

### Features

* **config:** read service credentials from a file or an environment variable ([#674](https://github.com/bardesss/arr-mcp/issues/674)) ([ba76804](https://github.com/bardesss/arr-mcp/commit/ba768042cabe104ea1ef2ac81ebdb55edca5e1de))
* **import:** map Lidarr download files to an album in import_download ([#667](https://github.com/bardesss/arr-mcp/issues/667)) ([259d31a](https://github.com/bardesss/arr-mcp/commit/259d31aa9670045f47eb1e1c8e845aa4ef52891b))
* **lidarr:** accept Lidarr webhooks in the library event log ([#639](https://github.com/bardesss/arr-mcp/issues/639)) ([991cf28](https://github.com/bardesss/arr-mcp/commit/991cf286f64726035dcd70f30307c96b654fad3e))
* **lidarr:** check and fix quality profiles with get_profile_issues and fix_profile ([#635](https://github.com/bardesss/arr-mcp/issues/635)) ([82a440a](https://github.com/bardesss/arr-mcp/commit/82a440a0624684026cf8b1956821d9b779791446))
* **lidarr:** check for a replacement album before retry_download ([#633](https://github.com/bardesss/arr-mcp/issues/633)) ([e0e46f3](https://github.com/bardesss/arr-mcp/commit/e0e46f3669eb6453680b3f99bbc11bc7e890794d))
* **lidarr:** read indexer seeding rules for get_stack_health ([#634](https://github.com/bardesss/arr-mcp/issues/634)) ([f986bd1](https://github.com/bardesss/arr-mcp/commit/f986bd1b3bd991391cd4a1e1802a34498b4b6444))
* **requests:** retry a failed Seerr request with respond_to_request ([#668](https://github.com/bardesss/arr-mcp/issues/668)) ([feb3ad1](https://github.com/bardesss/arr-mcp/commit/feb3ad116c25ed615f99bf2c6f617083817e4b2a))
* **sonarr:** set a series' rule for new seasons in update_media and add_media ([#630](https://github.com/bardesss/arr-mcp/issues/630)) ([bc38e2b](https://github.com/bardesss/arr-mcp/commit/bc38e2b55c1965c89bae6129ddeab622fc372ff0))
* **tools:** remove the aliases deprecated in 1.x ([#627](https://github.com/bardesss/arr-mcp/issues/627)) ([2a522d7](https://github.com/bardesss/arr-mcp/commit/2a522d7c991747f67af2cf094ded4cbd9605a3e7))
* **ui:** sidebar shell, phone menu and new palette for the config UI ([#669](https://github.com/bardesss/arr-mcp/issues/669)) ([9adb82a](https://github.com/bardesss/arr-mcp/commit/9adb82acb11f09183ad4f72a91c8cd370d9957ea))
* **ui:** v2 dashboard with attention list, grouped service rows and a connect panel ([#670](https://github.com/bardesss/arr-mcp/issues/670)) ([803f82f](https://github.com/bardesss/arr-mcp/commit/803f82fe11d4921578f2c2f1efb272f80ffda5a9))


### Bug Fixes

* **config:** refuse unknown top-level keys, and claim a file with no auth block ([#655](https://github.com/bardesss/arr-mcp/issues/655)) ([432fa91](https://github.com/bardesss/arr-mcp/commit/432fa9165bcb451dc70c05f492da77989f314e9a))
* **deps:** bump @hono/node-server from 2.1.5 to 2.1.6 ([#648](https://github.com/bardesss/arr-mcp/issues/648)) ([2183ccf](https://github.com/bardesss/arr-mcp/commit/2183ccfda8db481c18b1954080467cecd77b48e5))
* **deps:** bump hono from 4.13.14 to 4.13.18 ([#661](https://github.com/bardesss/arr-mcp/issues/661)) ([1de7204](https://github.com/bardesss/arr-mcp/commit/1de7204d75453abd940a21e7bc524fb252eb9954))
* **diagnose:** let a managed download outrank a stale request, and a library copy outrank adding it ([#645](https://github.com/bardesss/arr-mcp/issues/645)) ([06648a1](https://github.com/bardesss/arr-mcp/commit/06648a1adcdcee596c6b043a4885e7db1ef5117e))
* **diagnose:** match queue rows only from an *arr of the item's kind ([#638](https://github.com/bardesss/arr-mcp/issues/638)) ([2a65385](https://github.com/bardesss/arr-mcp/commit/2a65385771cbfce7ef6cbe1ac75d374440965dc0))
* **diagnose:** name the *arrs the stack runs in the managed remedy ([#631](https://github.com/bardesss/arr-mcp/issues/631)) ([3960c82](https://github.com/bardesss/arr-mcp/commit/3960c82a6dd93c02fc6e340f22b03f56eab51af9))
* **diagnose:** report the queue for series and the *arr's own import reasons ([#646](https://github.com/bardesss/arr-mcp/issues/646)) ([6d79274](https://github.com/bardesss/arr-mcp/commit/6d79274855afa3913ff4f25fb6e4ef014f5cd466))
* **downloads:** bind a pause to the torrents it previewed, and tidy its mark ([#659](https://github.com/bardesss/arr-mcp/issues/659)) ([a55ddf0](https://github.com/bardesss/arr-mcp/commit/a55ddf0831b26c74bb53c034bb8095966d9c1f27))
* **downloads:** resume only the torrents a pause stopped ([#643](https://github.com/bardesss/arr-mcp/issues/643)) ([cfabc6b](https://github.com/bardesss/arr-mcp/commit/cfabc6bd1c77c01785072ba4cd22aaa58222cb85))
* **history:** compare times as instants, and tighten diagnose's reads ([#662](https://github.com/bardesss/arr-mcp/issues/662)) ([d02c56a](https://github.com/bardesss/arr-mcp/commit/d02c56afae38abada3b2d290abbaf2151416be17))
* **history:** date and scope rows correctly ([#651](https://github.com/bardesss/arr-mcp/issues/651)) ([08ed19e](https://github.com/bardesss/arr-mcp/commit/08ed19e35acb2175c4263841b3807a1037e100c0))
* **queue:** list orphaned downloads instead of removing them ([#665](https://github.com/bardesss/arr-mcp/issues/665)) ([97161ec](https://github.com/bardesss/arr-mcp/commit/97161ec23ea522d5ade8eff080213625a07a70de))
* **queue:** name the *arr and client in the usenet rerun remedy ([#625](https://github.com/bardesss/arr-mcp/issues/625)) ([8155e97](https://github.com/bardesss/arr-mcp/commit/8155e97bc33c2535901dcea48d040a5c64bb7f53))
* **queue:** read a paused download from the client's own row ([#632](https://github.com/bardesss/arr-mcp/issues/632)) ([968f8d0](https://github.com/bardesss/arr-mcp/commit/968f8d065cdbc41babcec9b293614ca779964e17))
* **queue:** read post-processing and paused queues across the tools ([#640](https://github.com/bardesss/arr-mcp/issues/640)) ([a8c1579](https://github.com/bardesss/arr-mcp/commit/a8c15792453701640f038892ee5a21ff936a2f0f))
* **queue:** stop calling unmatched downloads orphaned media ([#642](https://github.com/bardesss/arr-mcp/issues/642)) ([f25de5f](https://github.com/bardesss/arr-mcp/commit/f25de5f7dbad7c330b1716daf5d37923ae0b34f5))
* **reads:** bound slow sweeps and page budgets, and offer imports Sonarr leaves pending ([#663](https://github.com/bardesss/arr-mcp/issues/663)) ([2dac85b](https://github.com/bardesss/arr-mcp/commit/2dac85b9ba2222ce6bba56503a0da98c6474f0a9))
* **reads:** degrade instead of failing or misleading ([#653](https://github.com/bardesss/arr-mcp/issues/653)) ([81a9d99](https://github.com/bardesss/arr-mcp/commit/81a9d99727c3fe08a43e57cf1a25f02d1f0b71bf))
* **reads:** page fully and say when a list is cut ([#652](https://github.com/bardesss/arr-mcp/issues/652)) ([9425558](https://github.com/bardesss/arr-mcp/commit/9425558479e9f5fcb61ffe56e647ea0ce29576c5))
* **reads:** share get_stack_health's log limit between the instances ([#672](https://github.com/bardesss/arr-mcp/issues/672)) ([c2b1432](https://github.com/bardesss/arr-mcp/commit/c2b143211837dce66351cb77811cca0fc4351ce1))
* **reads:** sort get_stack_health's failures before limit cuts them ([#678](https://github.com/bardesss/arr-mcp/issues/678)) ([abe086b](https://github.com/bardesss/arr-mcp/commit/abe086b4c82876451f7d2ef5a55ae07352e0c9ce))
* **releases:** refuse a release search for a whole series ([#641](https://github.com/bardesss/arr-mcp/issues/641)) ([d37607f](https://github.com/bardesss/arr-mcp/commit/d37607fb1651103bf4cba8d15c34c553965b905a))
* **seerr:** omit mediaType for get_requests issues with no media ids ([#673](https://github.com/bardesss/arr-mcp/issues/673)) ([b7ee3fe](https://github.com/bardesss/arr-mcp/commit/b7ee3fef70e9efccea4a49555f399d3905e6bbae))
* **seerr:** read every request status, encode searches strictly, and allow re-requests ([#649](https://github.com/bardesss/arr-mcp/issues/649)) ([263658c](https://github.com/bardesss/arr-mcp/commit/263658cffa1a948342a383deeac42f04987284db))
* **services:** test the credential, and keep upstream errors intact ([#654](https://github.com/bardesss/arr-mcp/issues/654)) ([d326e9b](https://github.com/bardesss/arr-mcp/commit/d326e9bbfd652ca7d29870efbf0e51906ab82c06))
* **set_watched:** count and refuse what Jellyfin would mark ([#644](https://github.com/bardesss/arr-mcp/issues/644)) ([cca1342](https://github.com/bardesss/arr-mcp/commit/cca1342c8519014f9f9f1bfbedc4a24e99147af6))
* **tools:** correct tool text and schema edges left by 2.0 ([#637](https://github.com/bardesss/arr-mcp/issues/637)) ([03a141f](https://github.com/bardesss/arr-mcp/commit/03a141f8ff9156613dfcabc27dc01183bf130f9b))
* **tools:** manage_indexer is safe tier only and no longer annotated `destructiveHint`, since deleting an indexer moved to `delete_indexer` ([#627](https://github.com/bardesss/arr-mcp/issues/627)) ([2a522d7](https://github.com/bardesss/arr-mcp/commit/2a522d7c991747f67af2cf094ded4cbd9605a3e7))
* **tools:** name the instance in every write preview's summary ([#671](https://github.com/bardesss/arr-mcp/issues/671)) ([5c2c5ca](https://github.com/bardesss/arr-mcp/commit/5c2c5cad73ce68d1238719ee9b258a0d14f296d3))
* **tools:** refuse empty and malformed inputs, and audit refusals ([#650](https://github.com/bardesss/arr-mcp/issues/650)) ([3ac0d0a](https://github.com/bardesss/arr-mcp/commit/3ac0d0aaa412ef3ce7da7b0a6db3e78efeb6bd93))
* **tools:** scope the bookdrop action, and tidy calendar, queue and release text ([#658](https://github.com/bardesss/arr-mcp/issues/658)) ([ec2c36b](https://github.com/bardesss/arr-mcp/commit/ec2c36bac55b040ec4ff28d5199a897710c62c39))
* **web:** close the repair-mode claim, trust forwarded headers only from set proxies, and bound unauthenticated noise ([#656](https://github.com/bardesss/arr-mcp/issues/656)) ([507b628](https://github.com/bardesss/arr-mcp/commit/507b628213af1379618eb6a3ce54d2965c4fa340))
* **web:** read Forwarded and trust the forwarded scheme only from set proxies ([#664](https://github.com/bardesss/arr-mcp/issues/664)) ([7710dbb](https://github.com/bardesss/arr-mcp/commit/7710dbb34741af69b88e72b0d26debba5cd778f6))
* **writes:** report a write that landed even when a later step fails ([#647](https://github.com/bardesss/arr-mcp/issues/647)) ([c2886f1](https://github.com/bardesss/arr-mcp/commit/c2886f18935430f5e43eeeb007294854706b58b1))
* **writes:** report queued commands, audit consistently, and check what a write targets ([#660](https://github.com/bardesss/arr-mcp/issues/660)) ([c9d3b74](https://github.com/bardesss/arr-mcp/commit/c9d3b74c2ece05016c2c82f972de2f4ed7fc86a5))


### Performance Improvements

* **tools:** cut repeated schema text and duplicate output ([#657](https://github.com/bardesss/arr-mcp/issues/657)) ([47871d8](https://github.com/bardesss/arr-mcp/commit/47871d875c52013cdf5ef618295bfb4b84372f22))

## [1.84.0](https://github.com/bardesss/arr-mcp/compare/v1.83.1...v1.84.0) (2026-11-11)


### Features

* offer the next call from get_queue and get_profile_issues ([#622](https://github.com/bardesss/arr-mcp/issues/622)) ([68d1248](https://github.com/bardesss/arr-mcp/commit/68d12483f40a4f24a5cc0a9c2ad155e2e1243760))
* **surface:** trim descriptions, kinds and instructions to the configured services ([#621](https://github.com/bardesss/arr-mcp/issues/621)) ([ba1f931](https://github.com/bardesss/arr-mcp/commit/ba1f9312a4e63e67cf06731b27e90efa1c26eb47))


### Bug Fixes

* **queue:** name the usenet rerun call, and word one-item pauses ([#620](https://github.com/bardesss/arr-mcp/issues/620)) ([03fab3a](https://github.com/bardesss/arr-mcp/commit/03fab3af5f49f53f177f93c281a2151efdb90827))

### Coming in 2.0.0

The next release is a major. It removes everything deprecated so far; each one still works in 1.84.0:

* `stack_health` and `diagnose`: use `get_stack_health` and `diagnose_media`, which take the same arguments.
* `lookup_media`: use `search_media` with `source: "discover"`.
* `clean_queue`: use `remove_queue_item` with `orphaned: true`.
* `trigger_scan` `import`, `remap`, `postprocess` and `bookdrop`, with `download_id`, `reassignments` and `mapping`: use `import_download`.
* `update_media` on Grimmory (`title`, `authors`, `series`, `series_number`, `lock_fields`, `unlock_fields`): use `update_book`.
* `set_monitoring` at artist level (`level: "artist"`, `artists`, `monitor_new_items`): use `update_media`.
* `manage_indexer` `delete`: use `delete_indexer`.
* `get_stack_health` `detail: "full"` options: use `get_instance_options`.
* `blocklist_media` `tmdb_id`: use `id`.

## [1.83.1](https://github.com/bardesss/arr-mcp/compare/v1.83.0...v1.83.1) (2026-11-11)


### Bug Fixes

* **add_media:** name a book by its title in the preview, and drop the Shelfmark add from the unverified list ([#616](https://github.com/bardesss/arr-mcp/issues/616)) ([2254f6e](https://github.com/bardesss/arr-mcp/commit/2254f6ed86e56c43313d50a749c9946be80c3a41))
* **diagnose:** word each queue state for what it is ([#615](https://github.com/bardesss/arr-mcp/issues/615)) ([c307aab](https://github.com/bardesss/arr-mcp/commit/c307aab7ac8960dec897f4ad8900aa5f6f418667))
* **discovery:** close the found services panel, show versions for added services and merge container duplicates ([#619](https://github.com/bardesss/arr-mcp/issues/619)) ([2604dab](https://github.com/bardesss/arr-mcp/commit/2604dabf3e1614112ff7c7cb4c364e70cf4963b1))
* Shelfmark failed-copy wording, discovery duplicates, anonymised fixtures and missing tests ([#618](https://github.com/bardesss/arr-mcp/issues/618)) ([5efd013](https://github.com/bardesss/arr-mcp/commit/5efd013ece48dfb6889c75bd5655f9f8603f1080))

## [1.83.0](https://github.com/bardesss/arr-mcp/compare/v1.82.1...v1.83.0) (2026-11-11)


### Features

* **add_media:** add a book through Shelfmark ([#613](https://github.com/bardesss/arr-mcp/issues/613)) ([8078d5f](https://github.com/bardesss/arr-mcp/commit/8078d5f0e16b21fe419277b37b2200238fda806b))
* **lidarr:** recent warnings and errors in stack_health ([#609](https://github.com/bardesss/arr-mcp/issues/609)) ([746b9c0](https://github.com/bardesss/arr-mcp/commit/746b9c003dbcf82133bfe98f6d6058241c1605f3))
* **remove_queue_item:** remove every orphaned download on one instance; clean_queue becomes an alias ([#612](https://github.com/bardesss/arr-mcp/issues/612)) ([036aadb](https://github.com/bardesss/arr-mcp/commit/036aadb73249373170e2a935ea7b8f228ecc1f39))
* **tools:** fix_profile applies a proven quality profile fix ([#614](https://github.com/bardesss/arr-mcp/issues/614)) ([9e7f35f](https://github.com/bardesss/arr-mcp/commit/9e7f35ffed7f6aa2a8ca7979c90a0b022638c9f2))
* **tools:** get_stack_health and diagnose_media, with the old names as aliases ([#611](https://github.com/bardesss/arr-mcp/issues/611)) ([06cb62b](https://github.com/bardesss/arr-mcp/commit/06cb62bbda62afd9870380d7356ac7b0c73cac27))

## [1.82.1](https://github.com/bardesss/arr-mcp/compare/v1.82.0...v1.82.1) (2026-11-10)


### Bug Fixes

* **lidarr:** no year for an album with no release date ([#608](https://github.com/bardesss/arr-mcp/issues/608)) ([7ca20df](https://github.com/bardesss/arr-mcp/commit/7ca20dfc969ff087f5a30b0649e3d6b13367e4c7))
* **queue:** say when remove_queue_item cannot blocklist ([#594](https://github.com/bardesss/arr-mcp/issues/594)) ([c6e0df9](https://github.com/bardesss/arr-mcp/commit/c6e0df95d9dc27817ec43a1980bad7638ae7fa57))

## [1.82.0](https://github.com/bardesss/arr-mcp/compare/v1.81.0...v1.82.0) (2026-11-10)


### Features

* **blocklist_media:** add and remove Radarr, Sonarr and Lidarr import exclusions ([#605](https://github.com/bardesss/arr-mcp/issues/605)) ([40c50b9](https://github.com/bardesss/arr-mcp/commit/40c50b98b9eab5b9397088ab9889468863ecaa2f))

## [1.81.0](https://github.com/bardesss/arr-mcp/compare/v1.80.0...v1.81.0) (2026-11-10)


### Features

* **seerr:** blocklist a title in Seerr from delete_media, and blocklist_media to add or lift one ([#603](https://github.com/bardesss/arr-mcp/issues/603)) ([899aee9](https://github.com/bardesss/arr-mcp/commit/899aee9db77f4f430ca1cb106fcdc2ccdd73e8e2)), closes [#602](https://github.com/bardesss/arr-mcp/issues/602)

## [1.80.0](https://github.com/bardesss/arr-mcp/compare/v1.79.0...v1.80.0) (2026-11-10)


### Features

* **search_media:** take over lookup_media, which stays as a deprecated alias ([#595](https://github.com/bardesss/arr-mcp/issues/595)) ([2408335](https://github.com/bardesss/arr-mcp/commit/2408335ad0c363d155608f7f543d6ee4ab2036cf))
* **tools:** delete_indexer, out of manage_indexer ([#600](https://github.com/bardesss/arr-mcp/issues/600)) ([d9b01be](https://github.com/bardesss/arr-mcp/commit/d9b01bec5dfc150b7d20a4b7611ca6668872e040))
* **tools:** get_instance_options, and a service filter on stack_health ([#596](https://github.com/bardesss/arr-mcp/issues/596)) ([16ffd29](https://github.com/bardesss/arr-mcp/commit/16ffd29ca9fa514d8deb3f330cf2928a6de3391b))
* **tools:** import_download, out of trigger_scan ([#599](https://github.com/bardesss/arr-mcp/issues/599)) ([843b1bf](https://github.com/bardesss/arr-mcp/commit/843b1bfecc4b4d84ab46808236e6aa61da341a63))
* **tools:** update_book for Grimmory edits, out of update_media ([#597](https://github.com/bardesss/arr-mcp/issues/597)) ([0fe2e93](https://github.com/bardesss/arr-mcp/commit/0fe2e937ae51eb62cc16239e78ee89823ecc683d))
* **update_media:** every Lidarr artist at once, and monitor_new_items; set_monitoring's artist level is deprecated ([#598](https://github.com/bardesss/arr-mcp/issues/598)) ([57b487b](https://github.com/bardesss/arr-mcp/commit/57b487b55f36b6b3c9b395d284e031ebc5d4f01f))


### Bug Fixes

* whats_wrong spacing, wider export guard, shutdown test startup wait ([#593](https://github.com/bardesss/arr-mcp/issues/593)) ([c112bc3](https://github.com/bardesss/arr-mcp/commit/c112bc38551dd53045408f8d02ac0235abd1469c))

## [1.79.0](https://github.com/bardesss/arr-mcp/compare/v1.78.0...v1.79.0) (2026-11-10)


### Features

* **tools:** list write tools only where their service is configured, and trim tools/list ([#587](https://github.com/bardesss/arr-mcp/issues/587)) ([26873a7](https://github.com/bardesss/arr-mcp/commit/26873a739065707008f41938c45b31ab4f5d7128))
* **whisparr:** report logs, history, downloads and running commands through Sonarr's shared helpers ([#590](https://github.com/bardesss/arr-mcp/issues/590)) ([a78ce71](https://github.com/bardesss/arr-mcp/commit/a78ce71ffc658d599a56ab61e2bda25dbcded2d6))

## [1.78.0](https://github.com/bardesss/arr-mcp/compare/v1.77.4...v1.78.0) (2026-11-10)


### Features

* **cleanuparr:** read standing strikes from Cleanuparr, and report manual events ([#584](https://github.com/bardesss/arr-mcp/issues/584)) ([8002fcb](https://github.com/bardesss/arr-mcp/commit/8002fcb7230398a2bc470d55f20dcda8a59bbf4c))

## [1.77.4](https://github.com/bardesss/arr-mcp/compare/v1.77.3...v1.77.4) (2026-11-10)


### Bug Fixes

* **cleanuparr:** mark 2.11 as tested, and drop Seeker cycle events from history ([#582](https://github.com/bardesss/arr-mcp/issues/582)) ([d05467c](https://github.com/bardesss/arr-mcp/commit/d05467cbaa891b69e11ce53a0585abbff296046c))

## [1.77.3](https://github.com/bardesss/arr-mcp/compare/v1.77.2...v1.77.3) (2026-11-10)


### Bug Fixes

* **stack_health:** list each service, failing check and disk in the text ([#580](https://github.com/bardesss/arr-mcp/issues/580)) ([dea90d2](https://github.com/bardesss/arr-mcp/commit/dea90d27f31859c76828e5017957e1f6a0aa458b))

## [1.77.2](https://github.com/bardesss/arr-mcp/compare/v1.77.1...v1.77.2) (2026-11-10)


### Bug Fixes

* **seerr:** identify the media each get_requests issue is about ([#578](https://github.com/bardesss/arr-mcp/issues/578)) ([fd41c0e](https://github.com/bardesss/arr-mcp/commit/fd41c0e6069259a6b98d0175f94f7207c75ff704))

## [1.77.1](https://github.com/bardesss/arr-mcp/compare/v1.77.0...v1.77.1) (2026-11-10)


### Bug Fixes

* **lidarr:** refuse a lidarr id that names no configured Lidarr ([#576](https://github.com/bardesss/arr-mcp/issues/576)) ([3877b30](https://github.com/bardesss/arr-mcp/commit/3877b308f2ba3f1b636bcec0faeea19e9a593168))

## [1.77.0](https://github.com/bardesss/arr-mcp/compare/v1.76.1...v1.77.0) (2026-11-09)


### Features

* **lidarr:** retag an artist's files through fix_metadata ([#565](https://github.com/bardesss/arr-mcp/issues/565)) ([633257c](https://github.com/bardesss/arr-mcp/commit/633257c69162bf18b869995376ebc15373b00000))


### Bug Fixes

* **adapters:** page Jellyfin library reads, reuse repeated reads, and expire Shelfmark's read-only latch ([#567](https://github.com/bardesss/arr-mcp/issues/567)) ([3026809](https://github.com/bardesss/arr-mcp/commit/30268099f0f810d65f2ed2605089d7d3ec219ab0))
* **http:** one half-open trial, one deadline per request, and capped discovery lookups ([#570](https://github.com/bardesss/arr-mcp/issues/570)) ([8624300](https://github.com/bardesss/arr-mcp/commit/8624300eef12b56fa8665393015208e716fbd22b))
* **packaging:** run the Proxmox LXC as its own user and tighten the build and CI ([#571](https://github.com/bardesss/arr-mcp/issues/571)) ([b3fce6b](https://github.com/bardesss/arr-mcp/commit/b3fce6b9c6202dbc32618ed94959357cef18482f))
* page Plex by header and reuse loaded rows in three tools ([#568](https://github.com/bardesss/arr-mcp/issues/568)) ([b29557f](https://github.com/bardesss/arr-mcp/commit/b29557fe9f4c75d689dceeca6674f9f50506c859))
* **web:** lazy user suggestions, per-peer sign-in throttle, Secure cookie over https, no loopback OAuth test ([#569](https://github.com/bardesss/arr-mcp/issues/569)) ([64c5e13](https://github.com/bardesss/arr-mcp/commit/64c5e13d9a9c6931774cf87fcfac8f3f71dc8c9d))


### Performance Improvements

* build tool schemas once instead of on every request ([#574](https://github.com/bardesss/arr-mcp/issues/574)) ([7ac7498](https://github.com/bardesss/arr-mcp/commit/7ac7498cdcdc48c2dbdb9859a171e872cbe7d865))

## [1.76.1](https://github.com/bardesss/arr-mcp/compare/v1.76.0...v1.76.1) (2026-11-09)


### Bug Fixes

* **arr:** window the blocklist and filtered-history reads, refuse a non-list response ([#563](https://github.com/bardesss/arr-mcp/issues/563)) ([3417135](https://github.com/bardesss/arr-mcp/commit/3417135f321852b1eb54d18bb91973c4b6f3ccc2))
* correct the server instructions, scope prompts to the surface and align cross-tool details ([#560](https://github.com/bardesss/arr-mcp/issues/560)) ([44ca536](https://github.com/bardesss/arr-mcp/commit/44ca536fe6dad85f56f74d6f9f1e258c88706bfd))
* **diagnose:** skip item probes on a title miss, read Bazarr per item and bound the whole call ([#562](https://github.com/bardesss/arr-mcp/issues/562)) ([e3a9aa7](https://github.com/bardesss/arr-mcp/commit/e3a9aa736de172e2a19cbc614d6c7e393a837ded))
* **seerr:** read one page of issues and one title's requests, not the whole request history ([#561](https://github.com/bardesss/arr-mcp/issues/561)) ([661dae9](https://github.com/bardesss/arr-mcp/commit/661dae9a9e37968a51c092db902e6ee00f2c2202))
* shut down cleanly on SIGTERM and stop re-downloading IMDb on every restart ([#559](https://github.com/bardesss/arr-mcp/issues/559)) ([cfb0a3d](https://github.com/bardesss/arr-mcp/commit/cfb0a3dd87fed27229978dcf9dad19e01be136ea))

## [1.76.0](https://github.com/bardesss/arr-mcp/compare/v1.75.2...v1.76.0) (2026-11-09)


### Features

* **lidarr:** delete an artist ([#554](https://github.com/bardesss/arr-mcp/issues/554)) ([1104b4a](https://github.com/bardesss/arr-mcp/commit/1104b4a2e307a0d3440e4086dc07a94572793034))

## [1.75.2](https://github.com/bardesss/arr-mcp/compare/v1.75.1...v1.75.2) (2026-11-09)


### Bug Fixes

* **lidarr:** say when a new metadata profile applies ([#550](https://github.com/bardesss/arr-mcp/issues/550)) ([c275f4e](https://github.com/bardesss/arr-mcp/commit/c275f4e216169e1fc6478bc240c41badf575e567))

## [1.75.1](https://github.com/bardesss/arr-mcp/compare/v1.75.0...v1.75.1) (2026-11-09)


### Bug Fixes

* draw generated passwords without modulo bias, and keep a denied cache write from failing the image build ([#551](https://github.com/bardesss/arr-mcp/issues/551)) ([be09aff](https://github.com/bardesss/arr-mcp/commit/be09aff48fffa2316684142e4b5ef7e0cef8d481))

## [1.75.0](https://github.com/bardesss/arr-mcp/compare/v1.74.0...v1.75.0) (2026-11-09)


### Features

* **add_media:** adopt an existing folder, and flag empty media-server series ([#544](https://github.com/bardesss/arr-mcp/issues/544)) ([8d38613](https://github.com/bardesss/arr-mcp/commit/8d3861391074344567d7655323ca9f91c9aa9193))
* **get_queue:** filter the queue on the server ([#539](https://github.com/bardesss/arr-mcp/issues/539)) ([44b69bf](https://github.com/bardesss/arr-mcp/commit/44b69bfda48c4e081a70d17f5f76bc3ce3b53df4)), closes [#530](https://github.com/bardesss/arr-mcp/issues/530)
* **get_queue:** seed time per tracker ([#540](https://github.com/bardesss/arr-mcp/issues/540)) ([fec1670](https://github.com/bardesss/arr-mcp/commit/fec16708141cfc32a81e628383e1d23a62cfd028)), closes [#531](https://github.com/bardesss/arr-mcp/issues/531)
* **mcp:** show poster cards in MCP Apps hosts ([#538](https://github.com/bardesss/arr-mcp/issues/538)) ([290320d](https://github.com/bardesss/arr-mcp/commit/290320dfb9aab732c5f744bb1d004bb005adaae2))
* **tools:** narrow search, lookup, queue and calendar to one kind ([#536](https://github.com/bardesss/arr-mcp/issues/536)) ([7ec2119](https://github.com/bardesss/arr-mcp/commit/7ec2119c24b4af8ab893c957f644f586cffeef71))
* **trigger_scan:** approve one Grimmory Bookdrop file ([#541](https://github.com/bardesss/arr-mcp/issues/541)) ([3a4edda](https://github.com/bardesss/arr-mcp/commit/3a4eddac809b1432962a9f9c420f1b5f53c03928)), closes [#532](https://github.com/bardesss/arr-mcp/issues/532)


### Bug Fixes

* restore the lockfile's libc fields, and keep the status on a rewrapped Shelfmark error ([#549](https://github.com/bardesss/arr-mcp/issues/549)) ([a6575ef](https://github.com/bardesss/arr-mcp/commit/a6575ef46270fb37555d860ba9af0d206653f8c1))
* **tools:** name the sibling tool to use in eight read descriptions ([#546](https://github.com/bardesss/arr-mcp/issues/546)) ([7686788](https://github.com/bardesss/arr-mcp/commit/76867888ba6d6e212fe7d07c2e90609c15525ecd))
* **update_media:** make a Lidarr metadata profile change a destructive-tier write ([#533](https://github.com/bardesss/arr-mcp/issues/533)) ([670e221](https://github.com/bardesss/arr-mcp/commit/670e221df50eed1cb401aeabf110321c20e4e47e))
* **update_media:** move Radarr and Sonarr files to a new root folder ([#548](https://github.com/bardesss/arr-mcp/issues/548)) ([58f661b](https://github.com/bardesss/arr-mcp/commit/58f661b347a002ce7530c0feb8519aba85165f81))
* **web:** unfence library events stored before the shorter closing marker ([#542](https://github.com/bardesss/arr-mcp/issues/542)) ([3a9b258](https://github.com/bardesss/arr-mcp/commit/3a9b25830e3808c1ed7e1e1daab00fffd56ec950))
* **writes:** bind what a preview showed and refuse a write before reading for it ([#537](https://github.com/bardesss/arr-mcp/issues/537)) ([2276e45](https://github.com/bardesss/arr-mcp/commit/2276e45cb6d272ce3d5c8a2b3912a62a426681f5))

## [1.74.0](https://github.com/bardesss/arr-mcp/compare/v1.73.1...v1.74.0) (2026-11-08)


### Features

* **lidarr:** change an artist's profiles, folder, monitoring and tags ([#527](https://github.com/bardesss/arr-mcp/issues/527)) ([cadfda6](https://github.com/bardesss/arr-mcp/commit/cadfda6ac87536f65b8f2facf5014ab80b0b579e))
* **tools:** take a title in place of an id on set_watched, set_monitoring and get_releases ([#528](https://github.com/bardesss/arr-mcp/issues/528)) ([9fc1c2f](https://github.com/bardesss/arr-mcp/commit/9fc1c2f3bd5e7464be273f5d3e6cdcc7c97e752f))


### Bug Fixes

* **add_media:** point at the refusal's own list instead of a stack_health call first ([#525](https://github.com/bardesss/arr-mcp/issues/525)) ([638a2b8](https://github.com/bardesss/arr-mcp/commit/638a2b804ebef49c85f7bc4d082bbaca89985378))
* **get_media_details:** answer a title the library lacks with what a lookup knows ([#526](https://github.com/bardesss/arr-mcp/issues/526)) ([61afee7](https://github.com/bardesss/arr-mcp/commit/61afee7b4d7f1f4d9d4c5e8cf085e5ef82e6aafc))

## [1.73.1](https://github.com/bardesss/arr-mcp/compare/v1.73.0...v1.73.1) (2026-11-08)


### Bug Fixes

* **library:** match original and alternate titles, flag ties in get_media_details ([#520](https://github.com/bardesss/arr-mcp/issues/520)) ([741125d](https://github.com/bardesss/arr-mcp/commit/741125dc87a28a17f2a8606591c1243b92adc6c2))
* **lidarr:** look up an artist nothing manages, and say None grabs nothing once monitored ([#514](https://github.com/bardesss/arr-mcp/issues/514)) ([0a581b8](https://github.com/bardesss/arr-mcp/commit/0a581b8b641143e08645d47fa7912eb0e504f722))
* **mcp:** cap tool descriptions and move field detail to arr://docs resources ([#522](https://github.com/bardesss/arr-mcp/issues/522)) ([e4c52ee](https://github.com/bardesss/arr-mcp/commit/e4c52eedbda204f390703e2179b5ca12a9f9df78)), closes [#518](https://github.com/bardesss/arr-mcp/issues/518)
* **mcp:** trim tools/list further and tailor it to the configured stack ([#524](https://github.com/bardesss/arr-mcp/issues/524)) ([9da2fac](https://github.com/bardesss/arr-mcp/commit/9da2fac22a7b8bb7d928e8344c2e7e107324ec09))

## [1.73.0](https://github.com/bardesss/arr-mcp/compare/v1.72.0...v1.73.0) (2026-11-08)


### Features

* **config-ui:** find services on the network and add them with the address filled in ([#515](https://github.com/bardesss/arr-mcp/issues/515)) ([540e1c3](https://github.com/bardesss/arr-mcp/commit/540e1c32b74cfeb364ab1199cf2c1f9c3a26a165))

## [1.72.0](https://github.com/bardesss/arr-mcp/compare/v1.71.0...v1.72.0) (2026-11-08)


### Features

* **mcp:** serve over stdio with --stdio, read-only ([#511](https://github.com/bardesss/arr-mcp/issues/511)) ([37f0545](https://github.com/bardesss/arr-mcp/commit/37f054553c3199bfc5ce0a45a9b45afb81381131))

## [1.71.0](https://github.com/bardesss/arr-mcp/compare/v1.70.0...v1.71.0) (2026-11-08)


### Features

* **lidarr:** add an artist, and look up artists to add ([#506](https://github.com/bardesss/arr-mcp/issues/506)) ([25b6768](https://github.com/bardesss/arr-mcp/commit/25b67681a5fb1b23bfa4654ee6c0f2b1f030248d))


### Bug Fixes

* **releases:** name a release in text so grab_release works without structuredContent ([#509](https://github.com/bardesss/arr-mcp/issues/509)) ([84a0547](https://github.com/bardesss/arr-mcp/commit/84a0547cbfcc640096569e9d684405962d3d7b48))

## [1.70.0](https://github.com/bardesss/arr-mcp/compare/v1.69.0...v1.70.0) (2026-11-07)


### Features

* **lidarr:** search the indexers for an artist or its albums ([#503](https://github.com/bardesss/arr-mcp/issues/503)) ([43f1323](https://github.com/bardesss/arr-mcp/commit/43f132358179259d828045a9a55b870e1dbd57fd))


### Bug Fixes

* **lidarr:** say an unmonitored artist does not stop a search ([#505](https://github.com/bardesss/arr-mcp/issues/505)) ([8047aea](https://github.com/bardesss/arr-mcp/commit/8047aea6045a36c1a6012605d3755a1cbfbf7872))

## [1.69.0](https://github.com/bardesss/arr-mcp/compare/v1.68.0...v1.69.0) (2026-11-07)


### Features

* **grimmory:** add book writes and the reads they need ([#501](https://github.com/bardesss/arr-mcp/issues/501)) ([75041ba](https://github.com/bardesss/arr-mcp/commit/75041baa982be7699f0c75b86e84ef72fc524108))

## [1.68.0](https://github.com/bardesss/arr-mcp/compare/v1.67.2...v1.68.0) (2026-11-07)


### Features

* add Grimmory as a read-only book library service ([#496](https://github.com/bardesss/arr-mcp/issues/496)) ([e630057](https://github.com/bardesss/arr-mcp/commit/e6300574c0ab6a6a0323eb06de2853f916fe9693))
* **lidarr:** list wanted albums and the album calendar ([#495](https://github.com/bardesss/arr-mcp/issues/495)) ([5b13076](https://github.com/bardesss/arr-mcp/commit/5b1307624116afb6a83767b08f57ef319173d821))

## [1.67.2](https://github.com/bardesss/arr-mcp/compare/v1.67.1...v1.67.2) (2026-11-07)


### Bug Fixes

* **web:** unfence health check sources and config connection test errors ([#492](https://github.com/bardesss/arr-mcp/issues/492)) ([cabd0c2](https://github.com/bardesss/arr-mcp/commit/cabd0c23893a4f03d57252738870f57534f97689))

## [1.67.1](https://github.com/bardesss/arr-mcp/compare/v1.67.0...v1.67.1) (2026-11-07)


### Bug Fixes

* **config:** name the failing field in a service that takes a list ([#489](https://github.com/bardesss/arr-mcp/issues/489)) ([677a242](https://github.com/bardesss/arr-mcp/commit/677a2426f3fcd56d45158646046f73643c9caa78))
* **repair:** redact the config error on the read-only page ([#490](https://github.com/bardesss/arr-mcp/issues/490)) ([8b98aee](https://github.com/bardesss/arr-mcp/commit/8b98aee01a9e616640cd8c410ff7d2fe794a1064))

## [1.67.0](https://github.com/bardesss/arr-mcp/compare/v1.66.0...v1.67.0) (2026-11-06)


### Features

* **stack-health:** report recent Prowlarr, Seerr and Bazarr log warnings at full ([#487](https://github.com/bardesss/arr-mcp/issues/487)) ([d84f34c](https://github.com/bardesss/arr-mcp/commit/d84f34cc66e7732ae4b06f4ed9aceccb4158d0eb))
* **stack-health:** report recent Radarr/Sonarr log warnings and errors at full ([#485](https://github.com/bardesss/arr-mcp/issues/485)) ([9c20a21](https://github.com/bardesss/arr-mcp/commit/9c20a2129a0cd3454509655b801ea364b06dd87b))


### Bug Fixes

* **stack-health:** remove auth headers and URL credentials from log lines ([#488](https://github.com/bardesss/arr-mcp/issues/488)) ([6bc95f8](https://github.com/bardesss/arr-mcp/commit/6bc95f8d5357f91bae8b89067ffe926706c805e6))

## [1.66.0](https://github.com/bardesss/arr-mcp/compare/v1.65.0...v1.66.0) (2026-11-06)


### Features

* **lidarr:** allow more than one Lidarr instance ([#477](https://github.com/bardesss/arr-mcp/issues/477)) ([0fefbe2](https://github.com/bardesss/arr-mcp/commit/0fefbe28fbca3fdf3f549b4aa0dccf18c78a1081))

## [1.65.0](https://github.com/bardesss/arr-mcp/compare/v1.64.0...v1.65.0) (2026-11-06)


### Features

* list the webhook triggers and add a copy button to the password ([#479](https://github.com/bardesss/arr-mcp/issues/479)) ([84a1a3b](https://github.com/bardesss/arr-mcp/commit/84a1a3bf383bdb09f12bb49ba4b682d956e2e143))
* split the configuration page into tabs ([#482](https://github.com/bardesss/arr-mcp/issues/482)) ([f25ee99](https://github.com/bardesss/arr-mcp/commit/f25ee990bc68197f5e80e4b88f27fbec8fdc215b))

## [1.64.0](https://github.com/bardesss/arr-mcp/compare/v1.63.0...v1.64.0) (2026-11-05)


### Features

* show and replace the webhook password with buttons on the config page ([#476](https://github.com/bardesss/arr-mcp/issues/476)) ([c5069b5](https://github.com/bardesss/arr-mcp/commit/c5069b51992da7b75f7a28d0812f8d776e9228dc))

## [1.63.0](https://github.com/bardesss/arr-mcp/compare/v1.62.0...v1.63.0) (2026-11-05)


### Features

* keep the config UI signed in while it is used and across restarts ([#472](https://github.com/bardesss/arr-mcp/issues/472)) ([40ed6a6](https://github.com/bardesss/arr-mcp/commit/40ed6a6c98246a8aca59f5ae6632590c58e45e61))
* receive and store webhook events ([#474](https://github.com/bardesss/arr-mcp/issues/474)) ([22158ef](https://github.com/bardesss/arr-mcp/commit/22158ef2a62ffe7add11c3a6c7bfcd640551fad4))
* surface webhook events in get_history, diagnose and the Logs page ([#475](https://github.com/bardesss/arr-mcp/issues/475)) ([26ea295](https://github.com/bardesss/arr-mcp/commit/26ea295a77bddf9a9ea0d49c378cccd23ab4ca6c))

## [1.62.0](https://github.com/bardesss/arr-mcp/compare/v1.61.0...v1.62.0) (2026-11-05)


### Features

* add Shelfmark for finding and downloading books ([#469](https://github.com/bardesss/arr-mcp/issues/469)) ([afd7bba](https://github.com/bardesss/arr-mcp/commit/afd7bba9fec2031b6a96211374bebac04740bacc))
* diagnose Lidarr artists ([#467](https://github.com/bardesss/arr-mcp/issues/467)) ([4f8cb91](https://github.com/bardesss/arr-mcp/commit/4f8cb911e7cd9d50afd9e055b28ff6c39d6cd9fa))


### Bug Fixes

* stop false watch warnings and wrong-title next steps ([#470](https://github.com/bardesss/arr-mcp/issues/470)) ([b062fdf](https://github.com/bardesss/arr-mcp/commit/b062fdf7809b73ef70de5d56f195e81e23b55378))

## [1.61.0](https://github.com/bardesss/arr-mcp/compare/v1.60.0...v1.61.0) (2026-11-05)


### Features

* **lidarr:** report disks, health checks and the last library scan ([#446](https://github.com/bardesss/arr-mcp/issues/446)) ([eea97c8](https://github.com/bardesss/arr-mcp/commit/eea97c84d4531374ed3bb10675b1b40e965563b5))
* mention missing subtitles in diagnose ([#465](https://github.com/bardesss/arr-mcp/issues/465)) ([c835fc1](https://github.com/bardesss/arr-mcp/commit/c835fc1dc9634408049e5be700fa67bd550117d3))

## [1.60.0](https://github.com/bardesss/arr-mcp/compare/v1.59.0...v1.60.0) (2026-11-05)


### Features

* return next steps as tool calls ([#463](https://github.com/bardesss/arr-mcp/issues/463)) ([57a8feb](https://github.com/bardesss/arr-mcp/commit/57a8feb90589bfea104a8216987f01b2f9d0b610))

## [1.59.0](https://github.com/bardesss/arr-mcp/compare/v1.58.0...v1.59.0) (2026-11-05)


### Features

* warn about other services before deleting or fetching media ([#461](https://github.com/bardesss/arr-mcp/issues/461)) ([80c704a](https://github.com/bardesss/arr-mcp/commit/80c704af5b5774cd00d9eb5567a3a054d4621133))

## [1.58.0](https://github.com/bardesss/arr-mcp/compare/v1.57.2...v1.58.0) (2026-11-05)


### Features

* match diagnose queue rows by id before title ([#458](https://github.com/bardesss/arr-mcp/issues/458)) ([a1d6dd2](https://github.com/bardesss/arr-mcp/commit/a1d6dd23363e6917b12dbac9859259f7eb299357))
* report Prowlarr's commands in stack_health ([#460](https://github.com/bardesss/arr-mcp/issues/460)) ([400a524](https://github.com/bardesss/arr-mcp/commit/400a52467c4d58a0114fcfc7bbe8cab0c929bc27))

## [1.57.2](https://github.com/bardesss/arr-mcp/compare/v1.57.1...v1.57.2) (2026-11-05)


### Bug Fixes

* say that trigger_scan syncs indexers on Prowlarr ([#456](https://github.com/bardesss/arr-mcp/issues/456)) ([3f7ddfe](https://github.com/bardesss/arr-mcp/commit/3f7ddfe269e18b89f3de4e2193e911131d8818d2))

## [1.57.1](https://github.com/bardesss/arr-mcp/compare/v1.57.0...v1.57.1) (2026-11-05)


### Bug Fixes

* correct the whats_wrong and whats_new prompts ([#454](https://github.com/bardesss/arr-mcp/issues/454)) ([9058096](https://github.com/bardesss/arr-mcp/commit/90580960fd4801e0f9abb53b0348af43ef487601))

## [1.57.0](https://github.com/bardesss/arr-mcp/compare/v1.56.0...v1.57.0) (2026-11-05)


### Features

* named management API keys with read and admin tiers ([#451](https://github.com/bardesss/arr-mcp/issues/451)) ([38770a1](https://github.com/bardesss/arr-mcp/commit/38770a1e31d0924b6843560592612f61ad124609))


### Bug Fixes

* say that trigger_scan refreshes metadata on the *arrs ([#453](https://github.com/bardesss/arr-mcp/issues/453)) ([c471d4a](https://github.com/bardesss/arr-mcp/commit/c471d4a04e448da3bc0cda8f42b72695b0c402c7)), closes [#450](https://github.com/bardesss/arr-mcp/issues/450)
* word the manual import refusal by download state, so a failed or warning download gets its own remedy ([#437](https://github.com/bardesss/arr-mcp/issues/437)) ([39fb252](https://github.com/bardesss/arr-mcp/commit/39fb25244eeb65f127c8eef7d14b5d38df07f721))

## [1.56.0](https://github.com/bardesss/arr-mcp/compare/v1.55.0...v1.56.0) (2026-11-03)


### Features

* add a read-only Dispatcharr adapter ([#438](https://github.com/bardesss/arr-mcp/issues/438)) ([87380b1](https://github.com/bardesss/arr-mcp/commit/87380b149054e43650c70095050c2057473daceb))

## [1.55.0](https://github.com/bardesss/arr-mcp/compare/v1.54.0...v1.55.0) (2026-11-03)


### Features

* **lidarr:** rescan, rename and import downloads through trigger_scan ([#435](https://github.com/bardesss/arr-mcp/issues/435)) ([2af1713](https://github.com/bardesss/arr-mcp/commit/2af17137e81812be242df5f5158f335becb94ab1))

## [1.54.0](https://github.com/bardesss/arr-mcp/compare/v1.53.0...v1.54.0) (2026-11-02)


### Features

* **lidarr:** remove queue items and clean up orphaned downloads ([#430](https://github.com/bardesss/arr-mcp/issues/430)) ([2654ca0](https://github.com/bardesss/arr-mcp/commit/2654ca050218e0ee3c94c1f4a6adc941fc4fc921))

## [1.53.0](https://github.com/bardesss/arr-mcp/compare/v1.52.0...v1.53.0) (2026-11-02)


### Features

* **sabnzbd:** report health checks, and name Whisparr where it already answers ([#428](https://github.com/bardesss/arr-mcp/issues/428)) ([89fa6f2](https://github.com/bardesss/arr-mcp/commit/89fa6f2173d684abc8db1ab3ac87a6f55f3430f6))

## [1.52.0](https://github.com/bardesss/arr-mcp/compare/v1.51.0...v1.52.0) (2026-11-02)


### Features

* add a read-only Reclaimerr adapter ([#414](https://github.com/bardesss/arr-mcp/issues/414)) ([1769ffa](https://github.com/bardesss/arr-mcp/commit/1769ffa5805dd49d076f1808c54cbca9111a0713))
* **lidarr:** read the queue, history and blocklist ([#416](https://github.com/bardesss/arr-mcp/issues/416)) ([da37fa7](https://github.com/bardesss/arr-mcp/commit/da37fa747e30f4ee98c9ecbd7543a945862fa261))

## [1.51.0](https://github.com/bardesss/arr-mcp/compare/v1.50.1...v1.51.0) (2026-11-01)


### Features

* **get_playback:** count Jellyfin activity-log plays in history ([#424](https://github.com/bardesss/arr-mcp/issues/424)) ([ec12165](https://github.com/bardesss/arr-mcp/commit/ec12165beae4e4aa9bea873bf87ae26321f24633)), closes [#423](https://github.com/bardesss/arr-mcp/issues/423)

## [1.50.1](https://github.com/bardesss/arr-mcp/compare/v1.50.0...v1.50.1) (2026-11-01)


### Bug Fixes

* **deps:** bump node from `8ec5d75` to `54f84b4` ([#417](https://github.com/bardesss/arr-mcp/issues/417)) ([6371074](https://github.com/bardesss/arr-mcp/commit/63710742a967b166fdaa4bc169afc6b0af03c1f0))
* **deps:** bump the non-major group with 10 updates ([#419](https://github.com/bardesss/arr-mcp/issues/419)) ([dfa3976](https://github.com/bardesss/arr-mcp/commit/dfa3976df2c9d30cb827486d83f41f2b28db2436))

## [1.50.0](https://github.com/bardesss/arr-mcp/compare/v1.49.0...v1.50.0) (2026-10-31)


### Features

* **stack_health:** show what Cleanuparr's Queue Cleaner and Malware Blocker remove ([#413](https://github.com/bardesss/arr-mcp/issues/413)) ([a6a7574](https://github.com/bardesss/arr-mcp/commit/a6a75743fb2d6aa2978c6e1d4cb4b47544202316))

## [1.49.0](https://github.com/bardesss/arr-mcp/compare/v1.48.1...v1.49.0) (2026-10-31)


### Features

* add a read-only Cleanuparr adapter ([#366](https://github.com/bardesss/arr-mcp/issues/366)) ([276dd92](https://github.com/bardesss/arr-mcp/commit/276dd92a9188c9a99b1de26df4e5cef85ce478c7))
* **diagnose:** search download history when a title is in no library ([#410](https://github.com/bardesss/arr-mcp/issues/410)) ([6197eff](https://github.com/bardesss/arr-mcp/commit/6197eff7ccbfb9175c1b12f5221373854bce65fc))
* **get_queue:** say when a Cleanuparr rule falls due ([#411](https://github.com/bardesss/arr-mcp/issues/411)) ([eb11cd2](https://github.com/bardesss/arr-mcp/commit/eb11cd2e50bcdf1c6ede00b0feaa60e486b004d6))
* **stack_health:** check Cleanuparr rule coverage against the torrents ([#409](https://github.com/bardesss/arr-mcp/issues/409)) ([b0ebbb9](https://github.com/bardesss/arr-mcp/commit/b0ebbb96347195847088375446b6acb95b136909))
* **stack_health:** report Cleanuparr's cleaner modules and where they leave gaps ([#412](https://github.com/bardesss/arr-mcp/issues/412)) ([668876b](https://github.com/bardesss/arr-mcp/commit/668876b7f9534ce2160e65b19778b3634205dca1))


### Bug Fixes

* **lidarr:** let get_media_details return an artist ([#406](https://github.com/bardesss/arr-mcp/issues/406)) ([3c5b337](https://github.com/bardesss/arr-mcp/commit/3c5b337c65b985f7ee13124aa5423d6c9a7ce606))

## [1.48.1](https://github.com/bardesss/arr-mcp/compare/v1.48.0...v1.48.1) (2026-10-30)


### Bug Fixes

* **resolver:** resolve a title asked with an episode or a bare year ([#404](https://github.com/bardesss/arr-mcp/issues/404)) ([4e12931](https://github.com/bardesss/arr-mcp/commit/4e12931de2c5a81076e2c9ba09c68658d7a1e10a))

## [1.48.0](https://github.com/bardesss/arr-mcp/compare/v1.47.0...v1.48.0) (2026-10-30)


### Features

* **nzbget:** run post-processing again from trigger_scan ([#395](https://github.com/bardesss/arr-mcp/issues/395)) ([b9dc530](https://github.com/bardesss/arr-mcp/commit/b9dc5301dab63c7d62fd488052a93438f88e32e9))
* retry failed usenet downloads on SABnzbd and NZBGet ([#403](https://github.com/bardesss/arr-mcp/issues/403)) ([560e55b](https://github.com/bardesss/arr-mcp/commit/560e55b7ace79dd22c716e55bfd2b66da42b5f15))


### Bug Fixes

* **nzbget:** count health-aborted downloads as failed and tidy queue ETAs ([#400](https://github.com/bardesss/arr-mcp/issues/400)) ([665459d](https://github.com/bardesss/arr-mcp/commit/665459db4b06339de5613c23146a73c949a5a912))

## [1.47.0](https://github.com/bardesss/arr-mcp/compare/v1.46.0...v1.47.0) (2026-10-29)


### Features

* add Lidarr as a managed service ([#397](https://github.com/bardesss/arr-mcp/issues/397)) ([86c3d1a](https://github.com/bardesss/arr-mcp/commit/86c3d1af5ef602836a570650b2571204de6f3b23))

## [1.46.0](https://github.com/bardesss/arr-mcp/compare/v1.45.1...v1.46.0) (2026-10-29)


### Features

* add NZBGet as a download client ([#391](https://github.com/bardesss/arr-mcp/issues/391)) ([66286e4](https://github.com/bardesss/arr-mcp/commit/66286e463f723ba7a0c6e9601de193a207e4466b))


### Bug Fixes

* **deps:** bump @hono/node-server from 2.1.1 to 2.1.3 ([#393](https://github.com/bardesss/arr-mcp/issues/393)) ([582d758](https://github.com/bardesss/arr-mcp/commit/582d75862028b4f04990f1ef817b90e53fcd3b45))

## [1.45.1](https://github.com/bardesss/arr-mcp/compare/v1.45.0...v1.45.1) (2026-10-25)


### Bug Fixes

* **deps:** bump zod from 4.6.5 to 4.6.7 ([#387](https://github.com/bardesss/arr-mcp/issues/387)) ([cfc8026](https://github.com/bardesss/arr-mcp/commit/cfc8026a5015a2dd94124f00f483f836db8f1c06))

## [1.45.0](https://github.com/bardesss/arr-mcp/compare/v1.44.5...v1.45.0) (2026-10-24)


### Features

* Plex metadata repair is on by default ([#386](https://github.com/bardesss/arr-mcp/issues/386)) ([ef75937](https://github.com/bardesss/arr-mcp/commit/ef7593737ab31a15aef2cae4ec6d6f9f0e94dec7))


### Bug Fixes

* **deps:** bump @vitest/mocker and vitest ([#384](https://github.com/bardesss/arr-mcp/issues/384)) ([2625fba](https://github.com/bardesss/arr-mcp/commit/2625fba1312e4a3048ebe618095403334aa2b118))

## [1.44.5](https://github.com/bardesss/arr-mcp/compare/v1.44.4...v1.44.5) (2026-10-23)


### Bug Fixes

* fix_metadata verdict in the text, and three more gaps from the 1.44.4 rerun ([#381](https://github.com/bardesss/arr-mcp/issues/381)) ([c301c2a](https://github.com/bardesss/arr-mcp/commit/c301c2a15c7a919646283509088b5c982e686a2e)), closes [#312](https://github.com/bardesss/arr-mcp/issues/312)
* **metadata:** send a Plex item merging two Sonarr series to inspect ([#382](https://github.com/bardesss/arr-mcp/issues/382)) ([b2a0620](https://github.com/bardesss/arr-mcp/commit/b2a06203233036f4d5afdcec683a6e762da7bcfb)), closes [#312](https://github.com/bardesss/arr-mcp/issues/312)

## [1.44.4](https://github.com/bardesss/arr-mcp/compare/v1.44.3...v1.44.4) (2026-10-21)


### Bug Fixes

* **deps:** bump @modelcontextprotocol/server from 2.1.0 to 2.3.1 ([#377](https://github.com/bardesss/arr-mcp/issues/377)) ([96fc576](https://github.com/bardesss/arr-mcp/commit/96fc576179b2caf46cc1ed80fe4ef6d23d5d77fd))
* **deps:** bump hono from 4.13.9 to 4.13.13 ([#380](https://github.com/bardesss/arr-mcp/issues/380)) ([3052018](https://github.com/bardesss/arr-mcp/commit/305201879ad7ca6fccc0d0b0daca5807c8828a63))

## [1.44.3](https://github.com/bardesss/arr-mcp/compare/v1.44.2...v1.44.3) (2026-10-20)


### Bug Fixes

* drop the ETA on paused SABnzbd slots ([#376](https://github.com/bardesss/arr-mcp/issues/376)) ([9e01db4](https://github.com/bardesss/arr-mcp/commit/9e01db4a458b097a97bb154718da5a57f08ad45e))
* keep SABnzbd queue ETAs past 24 hours ([#374](https://github.com/bardesss/arr-mcp/issues/374)) ([fba60fc](https://github.com/bardesss/arr-mcp/commit/fba60fcfa0950adcc68e6915cdc5a961e38896b3)), closes [#371](https://github.com/bardesss/arr-mcp/issues/371)

## [1.44.2](https://github.com/bardesss/arr-mcp/compare/v1.44.1...v1.44.2) (2026-10-19)


### Bug Fixes

* close the detector gaps from the 1.44.1 rerun ([#372](https://github.com/bardesss/arr-mcp/issues/372)) ([e7aba8a](https://github.com/bardesss/arr-mcp/commit/e7aba8a4fbf7d1f96ce4b4e2988e1ba7b8fcaaff)), closes [#312](https://github.com/bardesss/arr-mcp/issues/312)

## [1.44.1](https://github.com/bardesss/arr-mcp/compare/v1.44.0...v1.44.1) (2026-10-18)


### Bug Fixes

* close the Plex metadata detector gaps from the 1.44.0 rerun ([#369](https://github.com/bardesss/arr-mcp/issues/369)) ([b5a1c7d](https://github.com/bardesss/arr-mcp/commit/b5a1c7ddec4ac7922d0b32c5fa3d29d8eaaa3ab7)), closes [#312](https://github.com/bardesss/arr-mcp/issues/312)
* language_preferred_not_required fires whenever the floor doesn't need the language ([#368](https://github.com/bardesss/arr-mcp/issues/368)) ([6455b6c](https://github.com/bardesss/arr-mcp/commit/6455b6c816adf9702ee0aa239453245f9ee07fd7)), closes [#367](https://github.com/bardesss/arr-mcp/issues/367)

## [1.44.0](https://github.com/bardesss/arr-mcp/compare/v1.43.0...v1.44.0) (2026-10-09)


### Features

* management API reads and sets the primary media server ([#364](https://github.com/bardesss/arr-mcp/issues/364)) ([c1937c4](https://github.com/bardesss/arr-mcp/commit/c1937c4b8caf66bb89226b67a68a35bc694820ba))

## [1.43.0](https://github.com/bardesss/arr-mcp/compare/v1.42.0...v1.43.0) (2026-10-09)


### Features

* allow Plex and Jellyfin together ([#362](https://github.com/bardesss/arr-mcp/issues/362)) ([8fc815e](https://github.com/bardesss/arr-mcp/commit/8fc815e0bc67e16d5891e523c0ec07086bfa55e7))

## [1.42.0](https://github.com/bardesss/arr-mcp/compare/v1.41.1...v1.42.0) (2026-10-08)


### Features

* manage_indexer adds public indexers and edits settings ([#360](https://github.com/bardesss/arr-mcp/issues/360)) ([b314568](https://github.com/bardesss/arr-mcp/commit/b314568de5d3731f9cfa67cfbbac9305c2a1c48a))

## [1.41.1](https://github.com/bardesss/arr-mcp/compare/v1.41.0...v1.41.1) (2026-10-08)


### Bug Fixes

* mark metadata findings that are only a language difference ([#358](https://github.com/bardesss/arr-mcp/issues/358)) ([a121d54](https://github.com/bardesss/arr-mcp/commit/a121d543e3bb400e5eb175b7565f9aaedfa76531))

## [1.41.0](https://github.com/bardesss/arr-mcp/compare/v1.40.0...v1.41.0) (2026-10-08)


### Features

* get_queue carries the import status messages ([#355](https://github.com/bardesss/arr-mcp/issues/355)) ([91ed01d](https://github.com/bardesss/arr-mcp/commit/91ed01d68929c93dbf1a975c0663275c9181abd9)), closes [#352](https://github.com/bardesss/arr-mcp/issues/352)
* trigger_scan import takes a mapping for files the service cannot place ([#357](https://github.com/bardesss/arr-mcp/issues/357)) ([ccc5bad](https://github.com/bardesss/arr-mcp/commit/ccc5bad36c061798ab84c8a22cd456ca3e05de21)), closes [#352](https://github.com/bardesss/arr-mcp/issues/352)

## [1.40.0](https://github.com/bardesss/arr-mcp/compare/v1.39.3...v1.40.0) (2026-10-08)


### Features

* manage_indexer disables or deletes a Prowlarr indexer ([#328](https://github.com/bardesss/arr-mcp/issues/328)) ([#353](https://github.com/bardesss/arr-mcp/issues/353)) ([f54ad11](https://github.com/bardesss/arr-mcp/commit/f54ad114f6b5d0afcd62154a39ccc68b8ee04d0b))

## [1.39.3](https://github.com/bardesss/arr-mcp/compare/v1.39.2...v1.39.3) (2026-10-08)


### Bug Fixes

* keep src runnable under Node type stripping ([#349](https://github.com/bardesss/arr-mcp/issues/349)) ([4973adc](https://github.com/bardesss/arr-mcp/commit/4973adccffe441da98a32453f38d939579b75cc3))
* metadata detector findings from the [#312](https://github.com/bardesss/arr-mcp/issues/312) rerun ([#350](https://github.com/bardesss/arr-mcp/issues/350)) ([30cd1a5](https://github.com/bardesss/arr-mcp/commit/30cd1a5ef580af4f71ae14ada96c3e7bb80f8b85))
* Plex repair rerun findings from [#312](https://github.com/bardesss/arr-mcp/issues/312) ([#348](https://github.com/bardesss/arr-mcp/issues/348)) ([3dcdd0b](https://github.com/bardesss/arr-mcp/commit/3dcdd0b35501b68ffb903fff744b0bdf90ca0d0a))

## [1.39.2](https://github.com/bardesss/arr-mcp/compare/v1.39.1...v1.39.2) (2026-10-08)


### Bug Fixes

* config page hides user:pass@ in service URLs ([#346](https://github.com/bardesss/arr-mcp/issues/346)) ([7ae2dfd](https://github.com/bardesss/arr-mcp/commit/7ae2dfde28d3f8df6a57d951afc6b24e974d75dc))
* fence the remaining upstream text, and match Seerr requests by user id ([#345](https://github.com/bardesss/arr-mcp/issues/345)) ([aad5a44](https://github.com/bardesss/arr-mcp/commit/aad5a4494b152f5ba47b6c64c936ac0c52a130e6))
* harden tool and config input against SSRF-style misuse ([#343](https://github.com/bardesss/arr-mcp/issues/343)) ([040f917](https://github.com/bardesss/arr-mcp/commit/040f917c48ad2411172978e52c8186fe81c55f7d))

## [1.39.1](https://github.com/bardesss/arr-mcp/compare/v1.39.0...v1.39.1) (2026-10-01)


### Bug Fixes

* **deps:** bump node from `6950b66` to `8ec5d75` ([#330](https://github.com/bardesss/arr-mcp/issues/330)) ([95e384d](https://github.com/bardesss/arr-mcp/commit/95e384d6a072686216666319f5816a730388086a))
* **deps:** bump the non-major group across 1 directory with 9 updates ([#332](https://github.com/bardesss/arr-mcp/issues/332)) ([d201676](https://github.com/bardesss/arr-mcp/commit/d201676de38f16029c0e7bc080e7e3a4030d099e))
* metadata detector false positives on a real Plex library ([#339](https://github.com/bardesss/arr-mcp/issues/339)) ([8bd4c0c](https://github.com/bardesss/arr-mcp/commit/8bd4c0c15ebdaddf5c54715fe7ede5cb2cc73bcc))
* Plex metadata repair findings from [#312](https://github.com/bardesss/arr-mcp/issues/312) ([#338](https://github.com/bardesss/arr-mcp/issues/338)) ([17cd1af](https://github.com/bardesss/arr-mcp/commit/17cd1af470fb3dbf9854e0f834506f64d9a7cf69))
* Plex per-user tools work without default_user ([#341](https://github.com/bardesss/arr-mcp/issues/341)) ([0288ea3](https://github.com/bardesss/arr-mcp/commit/0288ea3df774678ff0a87b80afaaa0f80b09bac1))
* read Jellyfin locks for metadata repair ([#340](https://github.com/bardesss/arr-mcp/issues/340)) ([9cb3e58](https://github.com/bardesss/arr-mcp/commit/9cb3e58d402de8a35e5ea173ee2af33b74a27a00))

## [1.39.0](https://github.com/bardesss/arr-mcp/compare/v1.38.1...v1.39.0) (2026-09-30)


### Features

* management API key and read endpoints ([#300](https://github.com/bardesss/arr-mcp/issues/300)) ([#321](https://github.com/bardesss/arr-mcp/issues/321)) ([759c776](https://github.com/bardesss/arr-mcp/commit/759c7760e1679344d2b395e1b79e3e6ca70117e4))
* management API writes ([#300](https://github.com/bardesss/arr-mcp/issues/300)) ([#324](https://github.com/bardesss/arr-mcp/issues/324)) ([59d180f](https://github.com/bardesss/arr-mcp/commit/59d180ffcfd48589d0ce747ef08c6c3c79cce069))


### Bug Fixes

* harden the management API before 1.39.0 ([#325](https://github.com/bardesss/arr-mcp/issues/325)) ([297df09](https://github.com/bardesss/arr-mcp/commit/297df093605f0c22277eabb8ca3f69da40b912d6))
* send credentials in a service URL as Basic auth ([#322](https://github.com/bardesss/arr-mcp/issues/322)) ([5a7774c](https://github.com/bardesss/arr-mcp/commit/5a7774c9718bee180af2b0c9b575939c64f75141))

## [1.38.1](https://github.com/bardesss/arr-mcp/compare/v1.38.0...v1.38.1) (2026-09-29)


### Bug Fixes

* advertise limit's lower bound as an inclusive minimum ([#318](https://github.com/bardesss/arr-mcp/issues/318)) ([6e2d6df](https://github.com/bardesss/arr-mcp/commit/6e2d6dfa88f0e5182a9ae1ed2a39a948886ba9c6)), closes [#316](https://github.com/bardesss/arr-mcp/issues/316)

## [1.38.0](https://github.com/bardesss/arr-mcp/compare/v1.37.0...v1.38.0) (2026-09-29)


### Features

* show seeding limits and what is seeding past them ([#309](https://github.com/bardesss/arr-mcp/issues/309)) ([#315](https://github.com/bardesss/arr-mcp/issues/315)) ([1e13892](https://github.com/bardesss/arr-mcp/commit/1e138925671efa9a4017367c9f005ced7455e52c))

## [1.37.0](https://github.com/bardesss/arr-mcp/compare/v1.36.0...v1.37.0) (2026-09-29)


### Features

* turn the Plex metadata repair on from the config page ([#313](https://github.com/bardesss/arr-mcp/issues/313)) ([8cead99](https://github.com/bardesss/arr-mcp/commit/8cead995977387d54f3d88ab769f367cad4761a2))

## [1.36.0](https://github.com/bardesss/arr-mcp/compare/v1.35.0...v1.36.0) (2026-09-29)


### Features

* detect and repair Plex metadata, repair off by default ([#310](https://github.com/bardesss/arr-mcp/issues/310)) ([8e9a58d](https://github.com/bardesss/arr-mcp/commit/8e9a58d70b8e4c5f2b426f297552eabc6ab76b47))

## [1.35.0](https://github.com/bardesss/arr-mcp/compare/v1.34.1...v1.35.0) (2026-09-29)


### Features

* configure OAuth from the config page ([#306](https://github.com/bardesss/arr-mcp/issues/306)) ([20aeae4](https://github.com/bardesss/arr-mcp/commit/20aeae4856c43d199c30ac4adabb38d114b411a1))

## [1.34.1](https://github.com/bardesss/arr-mcp/compare/v1.34.0...v1.34.1) (2026-09-29)


### Bug Fixes

* answer 401, not 503, for an expired OAuth token while the issuer is down ([#304](https://github.com/bardesss/arr-mcp/issues/304)) ([c06e740](https://github.com/bardesss/arr-mcp/commit/c06e740382793b0ec5b6ac529855212890ab2508))

## [1.34.0](https://github.com/bardesss/arr-mcp/compare/v1.33.3...v1.34.0) (2026-09-29)


### Features

* named MCP tokens with a per-token ceiling and expiry ([#302](https://github.com/bardesss/arr-mcp/issues/302)) ([e20e8d1](https://github.com/bardesss/arr-mcp/commit/e20e8d12070af95eb83d02cd90ff8dcfd146c8ea))

## [1.33.3](https://github.com/bardesss/arr-mcp/compare/v1.33.2...v1.33.3) (2026-09-29)


### Bug Fixes

* refuse a request_media preview for a TMDB id Seerr cannot resolve ([#297](https://github.com/bardesss/arr-mcp/issues/297)) ([f9e37fe](https://github.com/bardesss/arr-mcp/commit/f9e37feaa1772e177c85ce271983daf50024820c))

## [1.33.2](https://github.com/bardesss/arr-mcp/compare/v1.33.1...v1.33.2) (2026-09-25)


### Bug Fixes

* read only the rows get_history and get_wanted return ([#294](https://github.com/bardesss/arr-mcp/issues/294)) ([ceca56f](https://github.com/bardesss/arr-mcp/commit/ceca56f14e621ce4d09ccf8e99d70bf805b39c96)), closes [#293](https://github.com/bardesss/arr-mcp/issues/293)

## [1.33.1](https://github.com/bardesss/arr-mcp/compare/v1.33.0...v1.33.1) (2026-09-24)


### Bug Fixes

* name the real scope in an OAuth refusal, and add Retry-After to the JWKS 503 ([#291](https://github.com/bardesss/arr-mcp/issues/291)) ([cb18a2b](https://github.com/bardesss/arr-mcp/commit/cb18a2b8a362eb40b7da9d0be36c67150e3eb8d3)), closes [#279](https://github.com/bardesss/arr-mcp/issues/279)

## [1.33.0](https://github.com/bardesss/arr-mcp/compare/v1.32.0...v1.33.0) (2026-09-22)


### Features

* search one Sonarr episode in get_releases and grab_release ([#289](https://github.com/bardesss/arr-mcp/issues/289)) ([004e28e](https://github.com/bardesss/arr-mcp/commit/004e28e285fcaf08a4ff065dc33d5be0ce7de163))


### Bug Fixes

* find an existing torrent when a magnet carries a base32 btih ([#288](https://github.com/bardesss/arr-mcp/issues/288)) ([2f7f417](https://github.com/bardesss/arr-mcp/commit/2f7f4174c53b93bc005e99dad3926d679fda388f))
* scrub and cap qBittorrent captures, and fail CI on any public IP in a fixture ([#287](https://github.com/bardesss/arr-mcp/issues/287)) ([c959688](https://github.com/bardesss/arr-mcp/commit/c959688a99bcdf33365a155dc32996b544927c06)), closes [#282](https://github.com/bardesss/arr-mcp/issues/282)

## [1.32.0](https://github.com/bardesss/arr-mcp/compare/v1.31.0...v1.32.0) (2026-09-21)


### Features

* report which audio languages a file carries ([#285](https://github.com/bardesss/arr-mcp/issues/285)) ([683572a](https://github.com/bardesss/arr-mcp/commit/683572aaa19c64399809f36cfb5e06ec971660a4)), closes [#283](https://github.com/bardesss/arr-mcp/issues/283)

## [1.31.0](https://github.com/bardesss/arr-mcp/compare/v1.30.0...v1.31.0) (2026-09-20)


### Features

* reassign a mislabeled Sonarr file, and rename what moved ([#275](https://github.com/bardesss/arr-mcp/issues/275)) ([9f8515a](https://github.com/bardesss/arr-mcp/commit/9f8515a7afcb0fa5c3b640a2f9d1014112111e3f))
* record which credential made each write ([#274](https://github.com/bardesss/arr-mcp/issues/274)) ([7db7a8d](https://github.com/bardesss/arr-mcp/commit/7db7a8d5aa02ad0e648223ab0272c824f81b0620))
* rename a rotated season through a temporary naming format ([#276](https://github.com/bardesss/arr-mcp/issues/276)) ([0ab2600](https://github.com/bardesss/arr-mcp/commit/0ab2600a06d188cbf00afccf9f4bb08727ce8389))
* scan a Plex library from trigger_scan ([#273](https://github.com/bardesss/arr-mcp/issues/273)) ([6a51f5e](https://github.com/bardesss/arr-mcp/commit/6a51f5eb46c96839873c898c6bcfff1567f61736))

## [1.30.0](https://github.com/bardesss/arr-mcp/compare/v1.29.0...v1.30.0) (2026-09-20)


### Features

* verify OAuth access tokens, scope as a ceiling over config ([#263](https://github.com/bardesss/arr-mcp/issues/263)) ([22365f0](https://github.com/bardesss/arr-mcp/commit/22365f03b93a4916cc9df4217320026d8d4dcc50))

## [1.29.0](https://github.com/bardesss/arr-mcp/compare/v1.28.0...v1.29.0) (2026-09-19)


### Features

* add a Proxmox VE LXC installer ([#266](https://github.com/bardesss/arr-mcp/issues/266)) ([8d74633](https://github.com/bardesss/arr-mcp/commit/8d74633fdc03ea0a4805314a0a9def06274bb1b5))

## [1.28.0](https://github.com/bardesss/arr-mcp/compare/v1.27.0...v1.28.0) (2026-09-18)


### Features

* advertise the endpoint as an OAuth 2.1 resource server ([#261](https://github.com/bardesss/arr-mcp/issues/261)) ([a0424df](https://github.com/bardesss/arr-mcp/commit/a0424df125a0a29791714fcb203f4dd4767bbc21))

## [1.27.0](https://github.com/bardesss/arr-mcp/compare/v1.26.8...v1.27.0) (2026-09-15)


### Features

* report quality profile faults, and add Profilarr ([#258](https://github.com/bardesss/arr-mcp/issues/258)) ([a19cba6](https://github.com/bardesss/arr-mcp/commit/a19cba617cd989b7898d1efbfc9854ffc7ede2c6))

## [1.26.8](https://github.com/bardesss/arr-mcp/compare/v1.26.7...v1.26.8) (2026-09-14)


### Bug Fixes

* declare an icon and the tool count in server.json ([#256](https://github.com/bardesss/arr-mcp/issues/256)) ([d490d69](https://github.com/bardesss/arr-mcp/commit/d490d6951b76218232a4087fd8b0b2ff5b9a0dbe))

## [1.26.7](https://github.com/bardesss/arr-mcp/compare/v1.26.6...v1.26.7) (2026-09-14)


### Bug Fixes

* give one next action when a confirmation token is rejected ([#253](https://github.com/bardesss/arr-mcp/issues/253)) ([c581462](https://github.com/bardesss/arr-mcp/commit/c581462ffc494fea5f1e31e348b9f45a46e7697d))

## [1.26.6](https://github.com/bardesss/arr-mcp/compare/v1.26.5...v1.26.6) (2026-09-14)


### Bug Fixes

* put the confirmation token in the preview text ([#249](https://github.com/bardesss/arr-mcp/issues/249)) ([316e1b8](https://github.com/bardesss/arr-mcp/commit/316e1b8195eb2071a8b29692be8adb9d390feffb))

## [1.26.5](https://github.com/bardesss/arr-mcp/compare/v1.26.4...v1.26.5) (2026-09-14)


### Bug Fixes

* accept a confirmation token with its prose formatting attached ([#250](https://github.com/bardesss/arr-mcp/issues/250)) ([1d654a1](https://github.com/bardesss/arr-mcp/commit/1d654a12d3b30619676862e86bf6c73c2f540da3))

## [1.26.4](https://github.com/bardesss/arr-mcp/compare/v1.26.3...v1.26.4) (2026-09-14)


### Bug Fixes

* **deps:** bump node from `0711b54` to `6950b66` ([#240](https://github.com/bardesss/arr-mcp/issues/240)) ([3fbf96c](https://github.com/bardesss/arr-mcp/commit/3fbf96c422355ae800195f689d0cfa33f5754fd8))
* **deps:** bump the non-major group with 7 updates ([#244](https://github.com/bardesss/arr-mcp/issues/244)) ([137193f](https://github.com/bardesss/arr-mcp/commit/137193fa8427f00faa6f7ada8463234a795ef513))

## [1.26.3](https://github.com/bardesss/arr-mcp/compare/v1.26.2...v1.26.3) (2026-09-13)


### Bug Fixes

* **deps:** patch four advisories, including three in hono ([#237](https://github.com/bardesss/arr-mcp/issues/237)) ([5f97782](https://github.com/bardesss/arr-mcp/commit/5f97782a9dc4e6c2de608dd1030d613b1ad5aabb))

## [1.26.2](https://github.com/bardesss/arr-mcp/compare/v1.26.1...v1.26.2) (2026-09-13)


### Bug Fixes

* list items in the text block, and keep get_library alive when Plex hides /accounts ([#235](https://github.com/bardesss/arr-mcp/issues/235)) ([a250de4](https://github.com/bardesss/arr-mcp/commit/a250de48466bddfebf232870e8d67b3626f86fc3))

## [1.26.1](https://github.com/bardesss/arr-mcp/compare/v1.26.0...v1.26.1) (2026-09-12)


### Bug Fixes

* stop fetch-specs.sh exiting 1 on a clean run ([#229](https://github.com/bardesss/arr-mcp/issues/229)) ([76f683d](https://github.com/bardesss/arr-mcp/commit/76f683d5b22dd0e15aa3c997585ad4dc790c794b))

## [1.26.0](https://github.com/bardesss/arr-mcp/compare/v1.25.3...v1.26.0) (2026-09-12)


### Features

* add the Whisparr V2 adapter ([#224](https://github.com/bardesss/arr-mcp/issues/224)) ([bbe2e33](https://github.com/bardesss/arr-mcp/commit/bbe2e331cd0b79e5ab50e490d6823eb63c463f22))

## [1.25.3](https://github.com/bardesss/arr-mcp/compare/v1.25.2...v1.25.3) (2026-09-11)


### Bug Fixes

* send Sonarr its own name for the import-list exclusion flag ([#225](https://github.com/bardesss/arr-mcp/issues/225)) ([749046a](https://github.com/bardesss/arr-mcp/commit/749046aca5c438c2dc9330400942b1ca4840b194))

## [1.25.2](https://github.com/bardesss/arr-mcp/compare/v1.25.1...v1.25.2) (2026-09-10)


### Bug Fixes

* **ui:** stack the log and problem tables into cards on a phone ([#222](https://github.com/bardesss/arr-mcp/issues/222)) ([bf4158f](https://github.com/bardesss/arr-mcp/commit/bf4158f8b1deb89e12887a7368903c8ce13c8f85))

## [1.25.1](https://github.com/bardesss/arr-mcp/compare/v1.25.0...v1.25.1) (2026-09-09)


### Bug Fixes

* say a download is still running, rather than passing on Radarr's 500 ([#220](https://github.com/bardesss/arr-mcp/issues/220)) ([7e8366a](https://github.com/bardesss/arr-mcp/commit/7e8366a9d95a6c6f25410193d826655387b63ce3))

## [1.25.0](https://github.com/bardesss/arr-mcp/compare/v1.24.0...v1.25.0) (2026-09-09)


### Features

* call Jellyfin's documented resume route, and raise the floor to 10.9 ([#218](https://github.com/bardesss/arr-mcp/issues/218)) ([bb2b7d5](https://github.com/bardesss/arr-mcp/commit/bb2b7d509d8e2dcc120a676663de8bfbad136555))

## [1.24.0](https://github.com/bardesss/arr-mcp/compare/v1.23.2...v1.24.0) (2026-09-09)


### Features

* report the root folders an *arr maps to nothing ([#214](https://github.com/bardesss/arr-mcp/issues/214)) ([9f22ca1](https://github.com/bardesss/arr-mcp/commit/9f22ca1afea875177830e60fef6ae58e5f9b2fbf)), closes [#213](https://github.com/bardesss/arr-mcp/issues/213)

## [1.23.2](https://github.com/bardesss/arr-mcp/compare/v1.23.1...v1.23.2) (2026-09-08)


### Bug Fixes

* correct the metadata detector's false positives and its remedy rule ([#208](https://github.com/bardesss/arr-mcp/issues/208)) ([9dabacd](https://github.com/bardesss/arr-mcp/commit/9dabacdfff37ae5c3acfc703a350c1437e705075))

## [1.23.1](https://github.com/bardesss/arr-mcp/compare/v1.23.0...v1.23.1) (2026-09-08)


### Bug Fixes

* name the instance in audit targets, and say when a merged list is partial ([#206](https://github.com/bardesss/arr-mcp/issues/206)) ([de7aeaa](https://github.com/bardesss/arr-mcp/commit/de7aeaab7f3d064f4e9ab775a54b7f66f286cf2f))

## [1.23.0](https://github.com/bardesss/arr-mcp/compare/v1.22.0...v1.23.0) (2026-09-08)


### Features

* find and repair metadata that does not describe the files ([#204](https://github.com/bardesss/arr-mcp/issues/204)) ([4127920](https://github.com/bardesss/arr-mcp/commit/4127920f32aa6fe65a1f7c277e1794ee05413d5e))

## [1.22.0](https://github.com/bardesss/arr-mcp/compare/v1.21.2...v1.22.0) (2026-09-08)


### Features

* let the download clients and Prowlarr be configured more than once ([#200](https://github.com/bardesss/arr-mcp/issues/200)) ([1b6a3af](https://github.com/bardesss/arr-mcp/commit/1b6a3affadb8aa4df4f584ce101803a5105fe443))

## [1.21.2](https://github.com/bardesss/arr-mcp/compare/v1.21.1...v1.21.2) (2026-09-06)


### Bug Fixes

* **qbittorrent:** accept the 5.2 login shape (204 + QBT_SID_&lt;port&gt;) ([#197](https://github.com/bardesss/arr-mcp/issues/197)) ([414a908](https://github.com/bardesss/arr-mcp/commit/414a908323e9c1d9ead6844800fc8902def25e63)), closes [#195](https://github.com/bardesss/arr-mcp/issues/195)

## [1.21.1](https://github.com/bardesss/arr-mcp/compare/v1.21.0...v1.21.1) (2026-09-05)


### Bug Fixes

* **logs:** show a line's fields, and record who a refused request came from ([#193](https://github.com/bardesss/arr-mcp/issues/193)) ([11c0031](https://github.com/bardesss/arr-mcp/commit/11c0031c9884dd8b55e88d1314f53b9dbb0fe015))

## [1.21.0](https://github.com/bardesss/arr-mcp/compare/v1.20.0...v1.21.0) (2026-09-04)


### Features

* **plex:** read-only Plex adapter, verified against a live 1.43.3.10896 ([#188](https://github.com/bardesss/arr-mcp/issues/188)) ([392bbe3](https://github.com/bardesss/arr-mcp/commit/392bbe396c06ec295daaee2ee7482cbc7d5da8a7))

## [1.20.0](https://github.com/bardesss/arr-mcp/compare/v1.19.0...v1.20.0) (2026-09-02)


### Features

* close the [#189](https://github.com/bardesss/arr-mcp/issues/189) tool gaps (ids on merged records, add/update options, manual import) ([#190](https://github.com/bardesss/arr-mcp/issues/190)) ([01ffa28](https://github.com/bardesss/arr-mcp/commit/01ffa286d931f7377fce004a85d10b067229c57c))

## [1.19.0](https://github.com/bardesss/arr-mcp/compare/v1.18.1...v1.19.0) (2026-08-31)


### Features

* serve a config repair page instead of crash-looping on an invalid config ([#185](https://github.com/bardesss/arr-mcp/issues/185)) ([cf233a4](https://github.com/bardesss/arr-mcp/commit/cf233a4d979e482a11d6233a0bbdf98deda4f297))


### Bug Fixes

* keep /healthz reachable when allowed_hosts is pinned ([#186](https://github.com/bardesss/arr-mcp/issues/186)) ([fe4aede](https://github.com/bardesss/arr-mcp/commit/fe4aede44aef7071ef0c5b63049edaf8ce5483df))

## [1.18.1](https://github.com/bardesss/arr-mcp/compare/v1.18.0...v1.18.1) (2026-08-31)


### Bug Fixes

* say when no media server is configured instead of answering zero ([#181](https://github.com/bardesss/arr-mcp/issues/181)) ([9b1e2b6](https://github.com/bardesss/arr-mcp/commit/9b1e2b627e52238d3bde619f4f43d9fccb8335cc)), closes [#180](https://github.com/bardesss/arr-mcp/issues/180)

## [1.18.0](https://github.com/bardesss/arr-mcp/compare/v1.17.0...v1.18.0) (2026-08-23)


### Features

* align with the 2026-07-28 protocol revision — list caching, coverage, honest capabilities ([#178](https://github.com/bardesss/arr-mcp/issues/178)) ([54657b0](https://github.com/bardesss/arr-mcp/commit/54657b053caf5a929d1365d246381dbcb2f29e3a))

## [1.17.0](https://github.com/bardesss/arr-mcp/compare/v1.16.0...v1.17.0) (2026-08-23)


### Features

* five new writes and the blocklist pair — grab, request, pause, watched ([#176](https://github.com/bardesss/arr-mcp/issues/176)) ([a33409d](https://github.com/bardesss/arr-mcp/commit/a33409d5666c145f0cfcffecaee0105084961a94))

## [1.16.0](https://github.com/bardesss/arr-mcp/compare/v1.15.8...v1.16.0) (2026-08-23)


### Features

* three read tools and four extensions — history, wanted, releases ([#174](https://github.com/bardesss/arr-mcp/issues/174)) ([88b67b3](https://github.com/bardesss/arr-mcp/commit/88b67b3ea862749269a1deae410299d2cacabb59))

## [1.15.8](https://github.com/bardesss/arr-mcp/compare/v1.15.7...v1.15.8) (2026-08-23)


### Performance Improvements

* six internals fixes — library caching, arr consolidation, type-aware lint ([#172](https://github.com/bardesss/arr-mcp/issues/172)) ([66cf9d6](https://github.com/bardesss/arr-mcp/commit/66cf9d6faf6f7305eb78a8671c0ff0039188fc40))

## [1.15.7](https://github.com/bardesss/arr-mcp/compare/v1.15.6...v1.15.7) (2026-08-23)


### Performance Improvements

* serve IMDb discover from an index instead of sorting every candidate ([#170](https://github.com/bardesss/arr-mcp/issues/170)) ([0e5fa53](https://github.com/bardesss/arr-mcp/commit/0e5fa53aac9c9385f0b8aa90911675d68824c373))

## [1.15.6](https://github.com/bardesss/arr-mcp/compare/v1.15.5...v1.15.6) (2026-08-23)


### Bug Fixes

* harden the HTTP and transport boundary ([#168](https://github.com/bardesss/arr-mcp/issues/168)) ([e7dd9a2](https://github.com/bardesss/arr-mcp/commit/e7dd9a2d45de83ad7e15e4b8f161a4e88b26af99))

## [1.15.5](https://github.com/bardesss/arr-mcp/compare/v1.15.4...v1.15.5) (2026-08-22)


### Performance Improvements

* remove the quadratic library build and six smaller cleanups ([#166](https://github.com/bardesss/arr-mcp/issues/166)) ([607b13c](https://github.com/bardesss/arr-mcp/commit/607b13c6b87c5443b2038c6556fde0ac45d77e1d))

## [1.15.4](https://github.com/bardesss/arr-mcp/compare/v1.15.3...v1.15.4) (2026-08-22)


### Bug Fixes

* run the IMDb ingest off the event loop ([#163](https://github.com/bardesss/arr-mcp/issues/163)) ([e56d5b9](https://github.com/bardesss/arr-mcp/commit/e56d5b99238f36950f5edd82e4b3023bf77fa332))
* stop tools answering a different question than the one asked ([#162](https://github.com/bardesss/arr-mcp/issues/162)) ([f874c83](https://github.com/bardesss/arr-mcp/commit/f874c83707efc14a939aaa185828b9c101330095))

## [1.15.3](https://github.com/bardesss/arr-mcp/compare/v1.15.2...v1.15.3) (2026-08-22)


### Bug Fixes

* correct Seerr paging, id handling and phantom deletes ([#160](https://github.com/bardesss/arr-mcp/issues/160)) ([407f50c](https://github.com/bardesss/arr-mcp/commit/407f50c82cc0b2bf6e243021a6894fbe433fadd1))
* give the suite timeout headroom instead of the 5s default ([#159](https://github.com/bardesss/arr-mcp/issues/159)) ([8f10e80](https://github.com/bardesss/arr-mcp/commit/8f10e8031ee6a31893ed6396142d1b0f0946973d))
* harden config UI sessions and first-run claim ([#157](https://github.com/bardesss/arr-mcp/issues/157)) ([6415872](https://github.com/bardesss/arr-mcp/commit/64158725f026cc939220eaa6231ee27bf28a6ca2))

## [1.15.2](https://github.com/bardesss/arr-mcp/compare/v1.15.1...v1.15.2) (2026-08-22)


### Bug Fixes

* hold the config write guarantees on every path ([#154](https://github.com/bardesss/arr-mcp/issues/154)) ([05804a8](https://github.com/bardesss/arr-mcp/commit/05804a8801b1a7042cf2c98fdfb40a900ec2d95c))
* read fixtures in one pass so the guard stops timing out ([#155](https://github.com/bardesss/arr-mcp/issues/155)) ([4e303ce](https://github.com/bardesss/arr-mcp/commit/4e303cea1fdc8b83988bb0a84bdcbecfabeaf37b))

## [1.15.1](https://github.com/bardesss/arr-mcp/compare/v1.15.0...v1.15.1) (2026-08-22)


### Bug Fixes

* close credential leakage paths ([#152](https://github.com/bardesss/arr-mcp/issues/152)) ([fb6a095](https://github.com/bardesss/arr-mcp/commit/fb6a0959e17fa42c789efa2cb38e3259f294d2ee))

## [1.15.0](https://github.com/bardesss/arr-mcp/compare/v1.14.0...v1.15.0) (2026-08-18)


### Features

* add qBittorrent as a download client ([#150](https://github.com/bardesss/arr-mcp/issues/150)) ([243284d](https://github.com/bardesss/arr-mcp/commit/243284d72a07b1631abd6fa08fbe179469742c2a))

## [1.14.0](https://github.com/bardesss/arr-mcp/compare/v1.13.0...v1.14.0) (2026-08-16)


### Features

* ship an Unraid Community Applications template ([#145](https://github.com/bardesss/arr-mcp/issues/145)) ([c5e1f67](https://github.com/bardesss/arr-mcp/commit/c5e1f67f09908ae3e214537ef04b0dbdef5d1cac))

## [1.13.0](https://github.com/bardesss/arr-mcp/compare/v1.12.0...v1.13.0) (2026-08-16)


### Features

* **tools:** read orphaned queue items, and add clean_queue to remove them ([#140](https://github.com/bardesss/arr-mcp/issues/140)) ([3c28f77](https://github.com/bardesss/arr-mcp/commit/3c28f7788d894a45dfe8e2c13a3e2ed2b98e4b20))

## [1.12.0](https://github.com/bardesss/arr-mcp/compare/v1.11.1...v1.12.0) (2026-08-16)


### Features

* **tools:** add trigger_subtitle_search ([#137](https://github.com/bardesss/arr-mcp/issues/137)) ([f0ffba5](https://github.com/bardesss/arr-mcp/commit/f0ffba5b65a80d005634526827464e495a82f90b))


### Bug Fixes

* **scripts:** stop the integration script failing on the environment ([#139](https://github.com/bardesss/arr-mcp/issues/139)) ([911e9be](https://github.com/bardesss/arr-mcp/commit/911e9be05b227534056478aa378ace2463118221))

## [1.11.1](https://github.com/bardesss/arr-mcp/compare/v1.11.0...v1.11.1) (2026-08-16)


### Bug Fixes

* **http:** keep the url base when joining adapter paths ([#135](https://github.com/bardesss/arr-mcp/issues/135)) ([508b4d2](https://github.com/bardesss/arr-mcp/commit/508b4d2617587b52aaf8a6d77490984576e14eef)), closes [#134](https://github.com/bardesss/arr-mcp/issues/134)

## [1.11.0](https://github.com/bardesss/arr-mcp/compare/v1.10.0...v1.11.0) (2026-08-14)


### Features

* **ui:** give the project a mark, and collapse the service cards ([#130](https://github.com/bardesss/arr-mcp/issues/130)) ([ef2c1cd](https://github.com/bardesss/arr-mcp/commit/ef2c1cd9a16bb7dcb2a917be8601d350f2c79e35))

## [1.10.0](https://github.com/bardesss/arr-mcp/compare/v1.9.0...v1.10.0) (2026-08-14)


### Features

* **ci:** make the nightly spec re-fetch a compatibility verdict ([#127](https://github.com/bardesss/arr-mcp/issues/127)) ([bfd2e51](https://github.com/bardesss/arr-mcp/commit/bfd2e5110caaa287bdaf2d70655fe16b5b9148de))


### Bug Fixes

* **ci:** run fetch-specs.sh via bash, not its missing exec bit ([#129](https://github.com/bardesss/arr-mcp/issues/129)) ([a42f87f](https://github.com/bardesss/arr-mcp/commit/a42f87f56fb0d33bd2d22e2bddc820645ec810ab))

## [1.9.0](https://github.com/bardesss/arr-mcp/compare/v1.8.1...v1.9.0) (2026-08-14)


### Features

* **mcp:** accept the bearer token as a URL parameter for header-less clients ([#124](https://github.com/bardesss/arr-mcp/issues/124)) ([9cb9341](https://github.com/bardesss/arr-mcp/commit/9cb9341459c914fb4bea459d4bdb8b1dfa6716b6))

## [1.8.1](https://github.com/bardesss/arr-mcp/compare/v1.8.0...v1.8.1) (2026-08-13)


### Bug Fixes

* **config:** write the ui block so the theme switcher saves ([#119](https://github.com/bardesss/arr-mcp/issues/119)) ([0733f9f](https://github.com/bardesss/arr-mcp/commit/0733f9f6282f7d9c0c9b787b91257a32bf9db159))

## [1.8.0](https://github.com/bardesss/arr-mcp/compare/v1.7.0...v1.8.0) (2026-08-13)


### Features

* **ui:** service icons, and reproducible screenshots ([#117](https://github.com/bardesss/arr-mcp/issues/117)) ([7763286](https://github.com/bardesss/arr-mcp/commit/77632862da2b4e620a2b338760e67adf55d7ee4a))
* **ui:** a theme setting — `ui.theme`: system, dark or light ([#117](https://github.com/bardesss/arr-mcp/issues/117)) ([7763286](https://github.com/bardesss/arr-mcp/commit/77632862da2b4e620a2b338760e67adf55d7ee4a))


### Bug Fixes

* **ui:** legible warning and error colours in the light theme, which inherited values tuned for a dark panel ([#117](https://github.com/bardesss/arr-mcp/issues/117)) ([7763286](https://github.com/bardesss/arr-mcp/commit/77632862da2b4e620a2b338760e67adf55d7ee4a))

## [1.7.0](https://github.com/bardesss/arr-mcp/compare/v1.6.2...v1.7.0) (2026-08-13)


### Features

* list arr-mcp in the MCP Registry ([#114](https://github.com/bardesss/arr-mcp/issues/114)) ([6bd6b9e](https://github.com/bardesss/arr-mcp/commit/6bd6b9e4d6ed54f86417dc81bfbeb8c6a569d633))


### Bug Fixes

* pin and checksum the publisher binary the release runs ([#116](https://github.com/bardesss/arr-mcp/issues/116)) ([9baa5d7](https://github.com/bardesss/arr-mcp/commit/9baa5d72c8c008ffba7b7b6e6ce562915a616d1a))

## [1.6.2](https://github.com/bardesss/arr-mcp/compare/v1.6.1...v1.6.2) (2026-08-13)


### Bug Fixes

* everything from the code review, plus a README pass ([#112](https://github.com/bardesss/arr-mcp/issues/112)) ([5539180](https://github.com/bardesss/arr-mcp/commit/55391807e9b2a58e138967c9a6bdb53c22dcdd35))

## [1.6.1](https://github.com/bardesss/arr-mcp/compare/v1.6.0...v1.6.1) (2026-08-13)


### Bug Fixes

* build on trixie so the arm64 image can load better-sqlite3 ([#110](https://github.com/bardesss/arr-mcp/issues/110)) ([1424c90](https://github.com/bardesss/arr-mcp/commit/1424c90e4213a4b8409feff660a79cfb5cd68164))

## [1.6.0](https://github.com/bardesss/arr-mcp/compare/v1.5.0...v1.6.0) (2026-08-13)


### Features

* say what each tool is, so a client can tell a read from a delete ([#108](https://github.com/bardesss/arr-mcp/issues/108)) ([938244f](https://github.com/bardesss/arr-mcp/commit/938244f6c9368e66e238580c1a3962a504da876d)), closes [#103](https://github.com/bardesss/arr-mcp/issues/103)

## [1.5.0](https://github.com/bardesss/arr-mcp/compare/v1.4.3...v1.5.0) (2026-08-12)


### Features

* pagination, output schemas, and a plain-JSON transport path ([#106](https://github.com/bardesss/arr-mcp/issues/106)) ([dd5dbd8](https://github.com/bardesss/arr-mcp/commit/dd5dbd86a4bdb18632305334be807ee40fe366ac))

## [1.4.3](https://github.com/bardesss/arr-mcp/compare/v1.4.2...v1.4.3) (2026-08-12)


### Bug Fixes

* refuse a tool argument this server does not have, instead of dropping it ([#104](https://github.com/bardesss/arr-mcp/issues/104)) ([b262aa8](https://github.com/bardesss/arr-mcp/commit/b262aa848ac809a3480bce342aa9856bfb19165b))

## [1.4.2](https://github.com/bardesss/arr-mcp/compare/v1.4.1...v1.4.2) (2026-08-12)


### Bug Fixes

* make the config UI usable on a phone, and the write audit readable ([#99](https://github.com/bardesss/arr-mcp/issues/99)) ([19931d3](https://github.com/bardesss/arr-mcp/commit/19931d3674f9f389b052d2889fc11f9a17f8f141))

## [1.4.1](https://github.com/bardesss/arr-mcp/compare/v1.4.0...v1.4.1) (2026-08-12)


### Bug Fixes

* stop a service card save from switching the IMDb dataset off ([#97](https://github.com/bardesss/arr-mcp/issues/97)) ([ca82abf](https://github.com/bardesss/arr-mcp/commit/ca82abfc19be9467ecaaac79935051f109497130))

## [1.4.0](https://github.com/bardesss/arr-mcp/compare/v1.3.0...v1.4.0) (2026-08-11)


### Features

* unmonitor a season and delete its episode files ([#95](https://github.com/bardesss/arr-mcp/issues/95)) ([021c635](https://github.com/bardesss/arr-mcp/commit/021c635819f4181df863c7871f1e2aac498b0f88))

## [1.3.0](https://github.com/bardesss/arr-mcp/compare/v1.2.1...v1.3.0) (2026-08-11)


### Features

* answer whether a season is finished ([#93](https://github.com/bardesss/arr-mcp/issues/93)) ([53220f9](https://github.com/bardesss/arr-mcp/commit/53220f994bec613973f274bcf61256f461de5cbc))

## [1.2.1](https://github.com/bardesss/arr-mcp/compare/v1.2.0...v1.2.1) (2026-08-10)


### Bug Fixes

* reclaim leaked staging dirs, and take the IMDb dataset to 81 MB ([#91](https://github.com/bardesss/arr-mcp/issues/91)) ([c0583f6](https://github.com/bardesss/arr-mcp/commit/c0583f6329379e2c8c3d52d15a6d9a4ab9cd15bd))

## [1.2.0](https://github.com/bardesss/arr-mcp/compare/v1.1.0...v1.2.0) (2026-08-10)


### Features

* make a series' IMDb rating actually reachable ([#89](https://github.com/bardesss/arr-mcp/issues/89)) ([f9fbd8f](https://github.com/bardesss/arr-mcp/commit/f9fbd8fc3860c200ffe9f84ffc12f6f25494ba84))

## [1.1.0](https://github.com/bardesss/arr-mcp/compare/v1.0.0...v1.1.0) (2026-08-08)


### Bug Fixes

* the IMDb ingest ran the process out of memory ([#83](https://github.com/bardesss/arr-mcp/issues/83)) ([f3e4a95](https://github.com/bardesss/arr-mcp/commit/f3e4a9576a2e244da647b5442c261aac66909bd3))


### Miscellaneous Chores

* cut 1.1.0 — the squash subject decided the bump ([#85](https://github.com/bardesss/arr-mcp/issues/85)) ([4e8fc69](https://github.com/bardesss/arr-mcp/commit/4e8fc69c57e7e1d3f66816a00aaf767adbe89961))

## [1.0.0](https://github.com/bardesss/arr-mcp/compare/v0.9.0...v1.0.0) (2026-08-08)


### Features

* 1.0 — the tool surface is stable ([#80](https://github.com/bardesss/arr-mcp/issues/80)) ([a469841](https://github.com/bardesss/arr-mcp/commit/a469841ea6483f2af14f60997c5e9ef94d0118a8))


### Miscellaneous Chores

* cut 1.0.0 — the squash ate the footer ([#82](https://github.com/bardesss/arr-mcp/issues/82)) ([1348c51](https://github.com/bardesss/arr-mcp/commit/1348c51186242626ef67bae91e55365d16db08a6))

## [0.9.0](https://github.com/bardesss/arr-mcp/compare/v0.8.0...v0.9.0) (2026-08-08)


### Features

* prompts and resources — the questions worth asking ([#77](https://github.com/bardesss/arr-mcp/issues/77)) ([52bdb8c](https://github.com/bardesss/arr-mcp/commit/52bdb8c06f6e5cea6a7fcecd7b61ebfc90487859))


### Documentation

* write down the two-step for cutting a verified-late phase ([#79](https://github.com/bardesss/arr-mcp/issues/79)) ([605c0e3](https://github.com/bardesss/arr-mcp/commit/605c0e37000eabccecd6bcf3bdd093a67de12fe7))

## [0.8.0](https://github.com/bardesss/arr-mcp/compare/v0.7.3...v0.8.0) (2026-08-08)


### Features

* IMDb ratings, for series too ([#74](https://github.com/bardesss/arr-mcp/issues/74)) ([eabe9ad](https://github.com/bardesss/arr-mcp/commit/eabe9ad0a47038ca42abc8a46e716fdf7245df18))


### Miscellaneous Chores

* cut 0.8 as a phase rather than a patch ([#76](https://github.com/bardesss/arr-mcp/issues/76)) ([58d0ea3](https://github.com/bardesss/arr-mcp/commit/58d0ea30c4228f7ee3db5d122035f4bc675cb2eb))

## [0.7.3](https://github.com/bardesss/arr-mcp/compare/v0.7.2...v0.7.3) (2026-08-08)


### Bug Fixes

* group disks that differ only by a service's reporting precision ([#72](https://github.com/bardesss/arr-mcp/issues/72)) ([42733d7](https://github.com/bardesss/arr-mcp/commit/42733d741ba3003ff8b8c350eda8f149d140da58))

## [0.7.2](https://github.com/bardesss/arr-mcp/compare/v0.7.1...v0.7.2) (2026-08-08)


### Features

* test before adding, and one disk row per filesystem ([#70](https://github.com/bardesss/arr-mcp/issues/70)) ([3ffe5ad](https://github.com/bardesss/arr-mcp/commit/3ffe5add4f0ab53f7b81a6e1511c7392d2595f52))

## [0.7.1](https://github.com/bardesss/arr-mcp/compare/v0.7.0...v0.7.1) (2026-08-07)


### Features

* add from a dialog, test before saving, and stop the autofill ([#68](https://github.com/bardesss/arr-mcp/issues/68)) ([89df581](https://github.com/bardesss/arr-mcp/commit/89df581ff256257efee0b5cf95c311c348f76d53))

## [0.7.0](https://github.com/bardesss/arr-mcp/compare/v0.6.3...v0.7.0) (2026-08-07)


### Features

* give every service instance its own identity ([#64](https://github.com/bardesss/arr-mcp/issues/64)) ([f829819](https://github.com/bardesss/arr-mcp/commit/f8298198bb7b4bfb52fe1f286e8fbeb023c5560b))
* let tools name which instance, and merge reads across them ([#66](https://github.com/bardesss/arr-mcp/issues/66)) ([55e65d4](https://github.com/bardesss/arr-mcp/commit/55e65d40ac42fd8d0c47f2501a236fc9ee725a46))
* rebuild the configuration page around instances ([#67](https://github.com/bardesss/arr-mcp/issues/67)) ([28f0e5f](https://github.com/bardesss/arr-mcp/commit/28f0e5f15490163d97cd1df366cc2cd696172341))

## [0.6.3](https://github.com/bardesss/arr-mcp/compare/v0.6.2...v0.6.3) (2026-08-07)


### Features

* show the MCP endpoint and a copyable client config on the dashboard ([#61](https://github.com/bardesss/arr-mcp/issues/61)) ([476cb6c](https://github.com/bardesss/arr-mcp/commit/476cb6ccf53a68ef95a40fcc101bbd5f641b20a5))

## [0.6.2](https://github.com/bardesss/arr-mcp/compare/v0.6.1...v0.6.2) (2026-08-07)


### Bug Fixes

* set up arr-mcp in the browser instead of the container log ([#59](https://github.com/bardesss/arr-mcp/issues/59)) ([d66b240](https://github.com/bardesss/arr-mcp/commit/d66b240a26a1ef323a4306550a0aeadc19a19edd))

## [0.6.1](https://github.com/bardesss/arr-mcp/compare/v0.6.0...v0.6.1) (2026-08-06)


### Bug Fixes

* close the gaps the config UI shipped with ([#56](https://github.com/bardesss/arr-mcp/issues/56)) ([8f92c30](https://github.com/bardesss/arr-mcp/commit/8f92c3029b253ebf5eae9631ba2fa35ad2a349df))

## [0.6.0](https://github.com/bardesss/arr-mcp/compare/v0.5.1...v0.6.0) (2026-08-06)


### Features

* add the config UI, with hot reload ([#54](https://github.com/bardesss/arr-mcp/issues/54)) ([0c972b9](https://github.com/bardesss/arr-mcp/commit/0c972b91e97b2f6143ec67e3d9c0f78a2e1ee21a))

## [0.5.1](https://github.com/bardesss/arr-mcp/compare/v0.5.0...v0.5.1) (2026-08-06)


### Bug Fixes

* stop add_media picking a quality profile nobody asked for ([#50](https://github.com/bardesss/arr-mcp/issues/50)) ([9e20303](https://github.com/bardesss/arr-mcp/commit/9e20303689c5bf644e54cd7577ab042d770ac130))

## [0.5.0](https://github.com/bardesss/arr-mcp/compare/v0.4.0...v0.5.0) (2026-08-06)


### Features

* add add_media, the last of Phase 4's writes ([#49](https://github.com/bardesss/arr-mcp/issues/49)) ([c7cf733](https://github.com/bardesss/arr-mcp/commit/c7cf7330d146016ca882f00dee941228e38541f5))
* add the destructive writes, and the DELETE the arrs actually answer ([#47](https://github.com/bardesss/arr-mcp/issues/47)) ([537a2a6](https://github.com/bardesss/arr-mcp/commit/537a2a6fb6ed055bf3bbcad4f9683ecff6b702ed))
* add the write foundation and trigger_search ([#45](https://github.com/bardesss/arr-mcp/issues/45)) ([260fc1f](https://github.com/bardesss/arr-mcp/commit/260fc1f2f73997cabc63daab877168cae46fb7c5))
* manage Seerr requests, and give their previews a title to show ([#48](https://github.com/bardesss/arr-mcp/issues/48)) ([3f88cd2](https://github.com/bardesss/arr-mcp/commit/3f88cd2c3d71bcbbe9f306404de05a71f9f2119d))

## [0.4.0](https://github.com/bardesss/arr-mcp/compare/v0.3.1...v0.4.0) (2026-08-06)


### Features

* add a single-flight TTL cache ([#26](https://github.com/bardesss/arr-mcp/issues/26)) ([dd683b1](https://github.com/bardesss/arr-mcp/commit/dd683b1d624d902df00d7a6bcfe70d6c9c73e9d2))
* add diagnose, the tool the project exists for ([#40](https://github.com/bardesss/arr-mcp/issues/40)) ([d61f98d](https://github.com/bardesss/arr-mcp/commit/d61f98d27e0c0d08044db383a4a8306113023cef))
* add get_library, the three-way join ([#36](https://github.com/bardesss/arr-mcp/issues/36)) ([0ad7257](https://github.com/bardesss/arr-mcp/commit/0ad725798a4e4687da40ea2663481ba3d0432057))
* add the cached library loader ([#35](https://github.com/bardesss/arr-mcp/issues/35)) ([f2883d3](https://github.com/bardesss/arr-mcp/commit/f2883d3f4ed0b7e8aed0eaf5dfdbda18b5c038b0))
* add the diagnosis chain ([#39](https://github.com/bardesss/arr-mcp/issues/39)) ([8476512](https://github.com/bardesss/arr-mcp/commit/847651255e79b14141d4d2edf26c9fde7a447b8c))
* add the identity resolver and library index ([#29](https://github.com/bardesss/arr-mcp/issues/29)) ([024c048](https://github.com/bardesss/arr-mcp/commit/024c048ff61d73700e0ce71cce8ba60723f57f5d))
* read whole libraries from Radarr, Sonarr and Jellyfin ([#34](https://github.com/bardesss/arr-mcp/issues/34)) ([f92246d](https://github.com/bardesss/arr-mcp/commit/f92246d8b1bf86c1ee4ad1a8b2a3384dabc869be))


### Bug Fixes

* capture Jellyfin search the way the adapter actually calls it ([#30](https://github.com/bardesss/arr-mcp/issues/30)) ([323e6fd](https://github.com/bardesss/arr-mcp/commit/323e6fde087c640d04227ad2981727a2eac47deb))
* close the findings from Phase 3a's whole-phase review ([#33](https://github.com/bardesss/arr-mcp/issues/33)) ([6f47a1e](https://github.com/bardesss/arr-mcp/commit/6f47a1ef7fda8220ad44508c130290e10c0bd215))
* close the findings from Phase 3b's whole-phase review ([#44](https://github.com/bardesss/arr-mcp/issues/44)) ([8450eda](https://github.com/bardesss/arr-mcp/commit/8450edadeb98b3a1b1ed9398e746fc6ee0856d60))
* let a failure tell the model what to do about it ([#38](https://github.com/bardesss/arr-mcp/issues/38)) ([4426e17](https://github.com/bardesss/arr-mcp/commit/4426e17a0e183b81cf798f41d9ec8afb2c6889b4))
* produce VersionUnsupported, which nothing could reach ([#31](https://github.com/bardesss/arr-mcp/issues/31)) ([74fb832](https://github.com/bardesss/arr-mcp/commit/74fb8321de556576063c62d34bf900e109a48bcd))
* settle §21.4 and let a Sonarr series match its Seerr request ([#41](https://github.com/bardesss/arr-mcp/issues/41)) ([caf98f7](https://github.com/bardesss/arr-mcp/commit/caf98f710791d6989419b4bf785a08f06800a45b))

## [0.3.1](https://github.com/bardesss/arr-mcp/compare/v0.3.0...v0.3.1) (2026-08-05)


### Bug Fixes

* reconcile every Phase 2b adapter against a live stack (missed 0.3.0) ([#24](https://github.com/bardesss/arr-mcp/issues/24)) ([4470e76](https://github.com/bardesss/arr-mcp/commit/4470e76e3cc3e490479a973a0404d6fc32a3e3f7))

## [0.3.0](https://github.com/bardesss/arr-mcp/compare/v0.2.1...v0.3.0) (2026-08-05)


### Features

* complete Phase 2 — the ten read tools ([#23](https://github.com/bardesss/arr-mcp/issues/23)) ([4fd103c](https://github.com/bardesss/arr-mcp/commit/4fd103c15165ef75afad7e2578139a74526f9211))
* complete Phase 2a — seven adapters, registry, stack_health across eight services ([#22](https://github.com/bardesss/arr-mcp/issues/22)) ([0b8d614](https://github.com/bardesss/arr-mcp/commit/0b8d6144623cf277184c82f3e617c2252275c71b))
* Phase 2a foundation — per-service config, ServiceHttp, capability interfaces ([#15](https://github.com/bardesss/arr-mcp/issues/15)) ([f5fefc8](https://github.com/bardesss/arr-mcp/commit/f5fefc88eb064f9321038257141dbd541aa8cccb))
* Phase 2b core modules — fencing, gathering, identity, budgets ([#17](https://github.com/bardesss/arr-mcp/issues/17)) ([00928d0](https://github.com/bardesss/arr-mcp/commit/00928d061f957e07b4393049df14e5290cf44009))
* vendor OpenAPI specs, codegen, and fixture capture with a secret guard ([#16](https://github.com/bardesss/arr-mcp/issues/16)) ([f3c6e50](https://github.com/bardesss/arr-mcp/commit/f3c6e501625e68a451ccd12e9ed36667d0eb55e8))


### Bug Fixes

* classify the connect failures a wrong LAN address actually produces ([#20](https://github.com/bardesss/arr-mcp/issues/20)) ([13d1306](https://github.com/bardesss/arr-mcp/commit/13d1306953da7ce9efd41f3ca4fa74bdcca98ddb))
* remove the byte order mark that broke release-please ([#19](https://github.com/bardesss/arr-mcp/issues/19)) ([36eb5bb](https://github.com/bardesss/arr-mcp/commit/36eb5bbabcab66ed7a4539cc1d9e4dfe8d2a5aad))

## [0.2.1](https://github.com/bardesss/arr-mcp/compare/v0.2.0...v0.2.1) (2026-08-05)


### Bug Fixes

* drop privileges by numeric id so PUID/PGID cannot silently fail ([#12](https://github.com/bardesss/arr-mcp/issues/12)) ([8060362](https://github.com/bardesss/arr-mcp/commit/8060362d2a261ba74d63e074c0f85636b33d8638))

## [0.2.0](https://github.com/bardesss/arr-mcp/compare/v0.1.0...v0.2.0) (2026-08-04)


### Features

* add error taxonomy and response shaping contract ([#3](https://github.com/bardesss/arr-mcp/issues/3)) ([29c03dd](https://github.com/bardesss/arr-mcp/commit/29c03dd48df88cf37b4d16a92649c64bd4441010))
* add multi-stage non-root container with PUID/PGID and healthcheck ([#6](https://github.com/bardesss/arr-mcp/issues/6)) ([262767e](https://github.com/bardesss/arr-mcp/commit/262767e9afc569acc7aa850e4ffc2f8412f666a1))
* add Radarr adapter with diagnosing connection test and circuit breaker ([#4](https://github.com/bardesss/arr-mcp/issues/4)) ([513a038](https://github.com/bardesss/arr-mcp/commit/513a03869bc0be72b56e11f005eb1f18f2438486))
* config schema and loader ([#2](https://github.com/bardesss/arr-mcp/issues/2)) ([3845ddd](https://github.com/bardesss/arr-mcp/commit/3845ddd1491cf4a65f945cb9bc8c8c57cfb77233))
* serve stateless MCP at /mcp behind required bearer auth ([#5](https://github.com/bardesss/arr-mcp/issues/5)) ([2c24e83](https://github.com/bardesss/arr-mcp/commit/2c24e83f0fd18c515b9d3151a6a0f3072e721957))


### Bug Fixes

* pin the first release to 0.1.0 rather than 1.0.0 ([#9](https://github.com/bardesss/arr-mcp/issues/9)) ([bf4f351](https://github.com/bardesss/arr-mcp/commit/bf4f351aad946e053b78381a7965ce7d87645cf9))
* publish version image tags, not just latest ([#10](https://github.com/bardesss/arr-mcp/issues/10)) ([350ef4b](https://github.com/bardesss/arr-mcp/commit/350ef4b4cacc46fd5ffab97075cff0977ec6f0d9))

## 0.1.0 (2026-08-04)


### Features

* add error taxonomy and response shaping contract ([#3](https://github.com/bardesss/arr-mcp/issues/3)) ([29c03dd](https://github.com/bardesss/arr-mcp/commit/29c03dd48df88cf37b4d16a92649c64bd4441010))
* add multi-stage non-root container with PUID/PGID and healthcheck ([#6](https://github.com/bardesss/arr-mcp/issues/6)) ([262767e](https://github.com/bardesss/arr-mcp/commit/262767e9afc569acc7aa850e4ffc2f8412f666a1))
* add Radarr adapter with diagnosing connection test and circuit breaker ([#4](https://github.com/bardesss/arr-mcp/issues/4)) ([513a038](https://github.com/bardesss/arr-mcp/commit/513a03869bc0be72b56e11f005eb1f18f2438486))
* config schema and loader ([#2](https://github.com/bardesss/arr-mcp/issues/2)) ([3845ddd](https://github.com/bardesss/arr-mcp/commit/3845ddd1491cf4a65f945cb9bc8c8c57cfb77233))
* serve stateless MCP at /mcp behind required bearer auth ([#5](https://github.com/bardesss/arr-mcp/issues/5)) ([2c24e83](https://github.com/bardesss/arr-mcp/commit/2c24e83f0fd18c515b9d3151a6a0f3072e721957))


### Bug Fixes

* pin the first release to 0.1.0 rather than 1.0.0 ([#9](https://github.com/bardesss/arr-mcp/issues/9)) ([bf4f351](https://github.com/bardesss/arr-mcp/commit/bf4f351aad946e053b78381a7965ce7d87645cf9))
