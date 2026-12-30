-- What members are called. The roster's first name is the legal one for some,
-- so the site had Alejandro Padilla, Joshua Hawley and Margaret Hassan, and a
-- search for Alex, Josh or Maggie found nobody.
--
-- nickname: the short name a member goes by ("Bernie"). Most have none.
--
-- officialName: their name as the House or the Senate lists it ("Bernard
-- Sanders").
--
-- Both start out NULL. Until the hourly roster job fills them in
-- (src/scripts/fetch-representatives.ts), pages show the first and last name,
-- as before.
ALTER TABLE "Representative"
  ADD COLUMN "nickname" TEXT,
  ADD COLUMN "officialName" TEXT;
