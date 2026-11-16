# Search name-variant seed list (for the clinic's review)

Generated from `src/platform/search/packs.ts` on 2026-11-16 (index version `engine@m8.1+arabic-latin@2026-11-02.1+indian-latin@2026-11-02.1+arabic-script@2026-11-16.1+devanagari@2026-11-16.1`). M8-04 / M8-12: the clinic reviews this list before go-live (14:159). Each line is one group: a search for any spelling finds every other spelling of the group. These are common given names and family words, not patient data.

How to review: mark a group that joins two different names (wrong), and add spellings the front desk sees that are missing. Changes go into the pack and raise its version; the rebuild job then rewrites the search rows.

## arabic-latin (version 2026-11-02.1, latin)

Arabic names written in English letters.

- mohammed, muhammad, mohamed, mohammad, muhammed, mohamad, muhamed
- ahmed, ahmad, ahamed
- abdul, abdel, abdal, abd, abdool, abdoul
- rahman, rahaman, rehman
- ali, aly
- omar, umar, umer
- yousef, yousuf, youssef, yousif, yusuf, yussef, yosef, joseph
- ibrahim, ibraheem, ebrahim
- hassan, hasan, hasen
- hussein, husain, hussain, husein, hossein
- khalid, khaled
- karim, kareem, kariem
- nasser, nasir, naseer, nasr
- saleh, salih, salah
- tariq, tareq, tarek
- rashid, rasheed
- faisal, faisel, faysal
- bin, ibn
- al, el
- fatima, fatimah, fatema, fatemah
- aisha, aysha, ayesha, aesha
- khadija, khadijah, khadeeja
- maryam, mariam, maryem
- layla, laila, leila, leyla

## indian-latin (version 2026-11-02.1, latin)

Indian names written in English letters.

- suresh, sureesh
- rajesh, rajeesh
- krishna, krushna, krsna
- lakshmi, laxmi, lakshamy
- ganesh, ganesha, ganesa
- vishnu, vishno, bisnu
- shiva, shiv, siva
- priya, priyaa
- ramesh, rameesh
- venkatesh, venkatheesh, venkatesa
- subramanian, subramaniam, subrahmaniam, subrahmanyam
- srinivas, shrinivas, sreenivas
- narasimha, narsimha, narasimhan
- anand, aanand
- patel, patil

## arabic-script (version 2026-11-16.1, arabic)

Arabic letters: diacritics and tatweel removed, alef, taa marbuta and alef maqsura unified.

Normalisation only, no variant groups.

## devanagari (version 2026-11-16.1, devanagari)

Devanagari letters: Unicode NFKC, vowel signs kept.

Normalisation only, no variant groups.
