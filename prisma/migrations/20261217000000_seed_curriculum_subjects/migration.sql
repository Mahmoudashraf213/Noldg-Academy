-- Seed official 2025/2026 Egyptian graded curriculum subjects and link them to all 22 active study tracks.
-- Excludes non-graded subjects/activities (religion, ICT, art, PE, non-graded second languages) and Azhar Sharia subjects.
-- Fully idempotent: safe to re-run without duplicating existing subjects or track_subjects links.
DO $$
DECLARE
  subj_name TEXT;
  all_subjects TEXT[] := ARRAY[
    -- Arabic-medium core subjects (General, Azhar cultural, Egyptian Baccalaureate, and shared Humanities)
    'اللغة العربية',
    'اللغة الإنجليزية',
    'الرياضيات',
    'العلوم',
    'العلوم المتكاملة',
    'الفيزياء',
    'الكيمياء',
    'الأحياء',
    'الدراسات الاجتماعية',
    'التاريخ',
    'الجغرافيا',
    'الفلسفة والمنطق',
    'علم النفس والاجتماع',
    'الإحصاء',
    'الاقتصاد',
    'المحاسبة',
    'إدارة الأعمال',
    'البرمجة والذكاء الاصطناعي',
    'اللغة الفرنسية',
    'اللغة الألمانية',
    'اللغة الإيطالية',
    'اللغة الإسبانية',
    -- Language Schools (Experimental / Languages) dedicated English-medium subjects
    'English',
    'Math',
    'Science',
    'Integrated Sciences',
    'Physics',
    'Chemistry',
    'Biology',
    'Statistics',
    -- American Diploma (EST / ACT / SAT) dedicated specialist subjects
    'Math (EST / ACT / SAT)',
    'English (EST / ACT / SAT)',
    'Biology (EST / ACT)',
    'Chemistry (EST / ACT)',
    'Physics (EST / ACT)'
  ];
BEGIN
  -- 1. Insert missing subjects idempotently.
  FOREACH subj_name IN ARRAY all_subjects LOOP
    IF NOT EXISTS (SELECT 1 FROM "subjects" WHERE "name" = subj_name) THEN
      INSERT INTO "subjects" ("name", "isActive", "updatedAt")
      VALUES (subj_name, true, NOW());
    END IF;
  END LOOP;

  -- 2. Link subjects to each active study track idempotently.
  INSERT INTO "track_subjects" ("trackId", "subjectId", "updatedAt")
  SELECT st."id", s."id", NOW()
  FROM (
    VALUES
      -- ==================== GENERAL (التعليم العام) ====================
      -- Prep 1, 2, 3
      ('general', 'preparatory', 1, 'اللغة العربية'),
      ('general', 'preparatory', 1, 'اللغة الإنجليزية'),
      ('general', 'preparatory', 1, 'الرياضيات'),
      ('general', 'preparatory', 1, 'العلوم'),
      ('general', 'preparatory', 1, 'الدراسات الاجتماعية'),
      ('general', 'preparatory', 2, 'اللغة العربية'),
      ('general', 'preparatory', 2, 'اللغة الإنجليزية'),
      ('general', 'preparatory', 2, 'الرياضيات'),
      ('general', 'preparatory', 2, 'العلوم'),
      ('general', 'preparatory', 2, 'الدراسات الاجتماعية'),
      ('general', 'preparatory', 3, 'اللغة العربية'),
      ('general', 'preparatory', 3, 'اللغة الإنجليزية'),
      ('general', 'preparatory', 3, 'الرياضيات'),
      ('general', 'preparatory', 3, 'العلوم'),
      ('general', 'preparatory', 3, 'الدراسات الاجتماعية'),
      -- Secondary 1 (Restructured 2025/2026: 6 graded subjects)
      ('general', 'secondary', 1, 'اللغة العربية'),
      ('general', 'secondary', 1, 'اللغة الإنجليزية'),
      ('general', 'secondary', 1, 'الرياضيات'),
      ('general', 'secondary', 1, 'العلوم المتكاملة'),
      ('general', 'secondary', 1, 'التاريخ'),
      ('general', 'secondary', 1, 'الفلسفة والمنطق'),
      -- Secondary 2 (Science + Literary graded subjects)
      ('general', 'secondary', 2, 'اللغة العربية'),
      ('general', 'secondary', 2, 'اللغة الإنجليزية'),
      ('general', 'secondary', 2, 'الرياضيات'),
      ('general', 'secondary', 2, 'الفيزياء'),
      ('general', 'secondary', 2, 'الكيمياء'),
      ('general', 'secondary', 2, 'الأحياء'),
      ('general', 'secondary', 2, 'التاريخ'),
      ('general', 'secondary', 2, 'الجغرافيا'),
      ('general', 'secondary', 2, 'علم النفس والاجتماع'),
      -- Secondary 3 (Science-Bio + Science-Math + Literary graded subjects)
      ('general', 'secondary', 3, 'اللغة العربية'),
      ('general', 'secondary', 3, 'اللغة الإنجليزية'),
      ('general', 'secondary', 3, 'الرياضيات'),
      ('general', 'secondary', 3, 'الفيزياء'),
      ('general', 'secondary', 3, 'الكيمياء'),
      ('general', 'secondary', 3, 'الأحياء'),
      ('general', 'secondary', 3, 'التاريخ'),
      ('general', 'secondary', 3, 'الجغرافيا'),
      ('general', 'secondary', 3, 'الإحصاء'),

      -- ==================== LANGUAGES (مدارس اللغات والتجريبي) ====================
      -- Prep 1, 2, 3 (Graded subjects only; Math/Science/English separated from General)
      ('languages', 'preparatory', 1, 'اللغة العربية'),
      ('languages', 'preparatory', 1, 'English'),
      ('languages', 'preparatory', 1, 'Math'),
      ('languages', 'preparatory', 1, 'Science'),
      ('languages', 'preparatory', 1, 'الدراسات الاجتماعية'),
      ('languages', 'preparatory', 2, 'اللغة العربية'),
      ('languages', 'preparatory', 2, 'English'),
      ('languages', 'preparatory', 2, 'Math'),
      ('languages', 'preparatory', 2, 'Science'),
      ('languages', 'preparatory', 2, 'الدراسات الاجتماعية'),
      ('languages', 'preparatory', 3, 'اللغة العربية'),
      ('languages', 'preparatory', 3, 'English'),
      ('languages', 'preparatory', 3, 'Math'),
      ('languages', 'preparatory', 3, 'Science'),
      ('languages', 'preparatory', 3, 'الدراسات الاجتماعية'),
      -- Secondary 1
      ('languages', 'secondary', 1, 'اللغة العربية'),
      ('languages', 'secondary', 1, 'English'),
      ('languages', 'secondary', 1, 'Math'),
      ('languages', 'secondary', 1, 'Integrated Sciences'),
      ('languages', 'secondary', 1, 'التاريخ'),
      ('languages', 'secondary', 1, 'الفلسفة والمنطق'),
      -- Secondary 2
      ('languages', 'secondary', 2, 'اللغة العربية'),
      ('languages', 'secondary', 2, 'English'),
      ('languages', 'secondary', 2, 'Math'),
      ('languages', 'secondary', 2, 'Physics'),
      ('languages', 'secondary', 2, 'Chemistry'),
      ('languages', 'secondary', 2, 'Biology'),
      ('languages', 'secondary', 2, 'التاريخ'),
      ('languages', 'secondary', 2, 'الجغرافيا'),
      ('languages', 'secondary', 2, 'علم النفس والاجتماع'),
      -- Secondary 3
      ('languages', 'secondary', 3, 'اللغة العربية'),
      ('languages', 'secondary', 3, 'English'),
      ('languages', 'secondary', 3, 'Math'),
      ('languages', 'secondary', 3, 'Physics'),
      ('languages', 'secondary', 3, 'Chemistry'),
      ('languages', 'secondary', 3, 'Biology'),
      ('languages', 'secondary', 3, 'التاريخ'),
      ('languages', 'secondary', 3, 'الجغرافيا'),
      ('languages', 'secondary', 3, 'Statistics'),

      -- ==================== EGYPTIAN BACCALAUREATE (البكالوريا المصرية) ====================
      -- Secondary 1 (Foundation year: 6 graded subjects)
      ('egyptian_baccalaureate', 'secondary', 1, 'اللغة العربية'),
      ('egyptian_baccalaureate', 'secondary', 1, 'اللغة الإنجليزية'),
      ('egyptian_baccalaureate', 'secondary', 1, 'التاريخ'),
      ('egyptian_baccalaureate', 'secondary', 1, 'الرياضيات'),
      ('egyptian_baccalaureate', 'secondary', 1, 'العلوم المتكاملة'),
      ('egyptian_baccalaureate', 'secondary', 1, 'الفلسفة والمنطق'),
      -- Secondary 2 (Core + 4 specialization tracks, graded subjects only)
      ('egyptian_baccalaureate', 'secondary', 2, 'اللغة العربية'),
      ('egyptian_baccalaureate', 'secondary', 2, 'اللغة الإنجليزية'),
      ('egyptian_baccalaureate', 'secondary', 2, 'التاريخ'),
      ('egyptian_baccalaureate', 'secondary', 2, 'الرياضيات'),
      ('egyptian_baccalaureate', 'secondary', 2, 'الفيزياء'),
      ('egyptian_baccalaureate', 'secondary', 2, 'الكيمياء'),
      ('egyptian_baccalaureate', 'secondary', 2, 'البرمجة والذكاء الاصطناعي'),
      ('egyptian_baccalaureate', 'secondary', 2, 'المحاسبة'),
      ('egyptian_baccalaureate', 'secondary', 2, 'إدارة الأعمال'),
      ('egyptian_baccalaureate', 'secondary', 2, 'علم النفس والاجتماع'),
      ('egyptian_baccalaureate', 'secondary', 2, 'اللغة الفرنسية'),
      ('egyptian_baccalaureate', 'secondary', 2, 'اللغة الألمانية'),
      ('egyptian_baccalaureate', 'secondary', 2, 'اللغة الإيطالية'),
      ('egyptian_baccalaureate', 'secondary', 2, 'اللغة الإسبانية'),
      -- Secondary 3 (Core + Advanced 4 tracks, graded subjects only)
      ('egyptian_baccalaureate', 'secondary', 3, 'اللغة العربية'),
      ('egyptian_baccalaureate', 'secondary', 3, 'اللغة الإنجليزية'),
      ('egyptian_baccalaureate', 'secondary', 3, 'الأحياء'),
      ('egyptian_baccalaureate', 'secondary', 3, 'الكيمياء'),
      ('egyptian_baccalaureate', 'secondary', 3, 'الرياضيات'),
      ('egyptian_baccalaureate', 'secondary', 3, 'الفيزياء'),
      ('egyptian_baccalaureate', 'secondary', 3, 'الاقتصاد'),
      ('egyptian_baccalaureate', 'secondary', 3, 'الجغرافيا'),
      ('egyptian_baccalaureate', 'secondary', 3, 'الإحصاء'),

      -- ==================== AL-AZHAR (الأزهر الشريف — المواد الثقافية واللغة العربية فقط بدون الشرعية) ====================
      -- Prep 1, 2, 3
      ('al_azhar', 'preparatory', 1, 'اللغة العربية'),
      ('al_azhar', 'preparatory', 1, 'اللغة الإنجليزية'),
      ('al_azhar', 'preparatory', 1, 'الرياضيات'),
      ('al_azhar', 'preparatory', 1, 'العلوم'),
      ('al_azhar', 'preparatory', 1, 'الدراسات الاجتماعية'),
      ('al_azhar', 'preparatory', 2, 'اللغة العربية'),
      ('al_azhar', 'preparatory', 2, 'اللغة الإنجليزية'),
      ('al_azhar', 'preparatory', 2, 'الرياضيات'),
      ('al_azhar', 'preparatory', 2, 'العلوم'),
      ('al_azhar', 'preparatory', 2, 'الدراسات الاجتماعية'),
      ('al_azhar', 'preparatory', 3, 'اللغة العربية'),
      ('al_azhar', 'preparatory', 3, 'اللغة الإنجليزية'),
      ('al_azhar', 'preparatory', 3, 'الرياضيات'),
      ('al_azhar', 'preparatory', 3, 'العلوم'),
      ('al_azhar', 'preparatory', 3, 'الدراسات الاجتماعية'),
      -- Secondary 1
      ('al_azhar', 'secondary', 1, 'اللغة العربية'),
      ('al_azhar', 'secondary', 1, 'اللغة الإنجليزية'),
      ('al_azhar', 'secondary', 1, 'الرياضيات'),
      ('al_azhar', 'secondary', 1, 'العلوم المتكاملة'),
      ('al_azhar', 'secondary', 1, 'التاريخ'),
      ('al_azhar', 'secondary', 1, 'الفلسفة والمنطق'),
      -- Secondary 2
      ('al_azhar', 'secondary', 2, 'اللغة العربية'),
      ('al_azhar', 'secondary', 2, 'اللغة الإنجليزية'),
      ('al_azhar', 'secondary', 2, 'الرياضيات'),
      ('al_azhar', 'secondary', 2, 'الفيزياء'),
      ('al_azhar', 'secondary', 2, 'الكيمياء'),
      ('al_azhar', 'secondary', 2, 'الأحياء'),
      ('al_azhar', 'secondary', 2, 'التاريخ'),
      ('al_azhar', 'secondary', 2, 'الجغرافيا'),
      ('al_azhar', 'secondary', 2, 'الفلسفة والمنطق'),
      ('al_azhar', 'secondary', 2, 'علم النفس والاجتماع'),
      ('al_azhar', 'secondary', 2, 'اللغة الفرنسية'),
      -- Secondary 3
      ('al_azhar', 'secondary', 3, 'اللغة العربية'),
      ('al_azhar', 'secondary', 3, 'اللغة الإنجليزية'),
      ('al_azhar', 'secondary', 3, 'الرياضيات'),
      ('al_azhar', 'secondary', 3, 'الفيزياء'),
      ('al_azhar', 'secondary', 3, 'الكيمياء'),
      ('al_azhar', 'secondary', 3, 'الأحياء'),
      ('al_azhar', 'secondary', 3, 'التاريخ'),
      ('al_azhar', 'secondary', 3, 'الجغرافيا'),
      ('al_azhar', 'secondary', 3, 'الفلسفة والمنطق'),
      ('al_azhar', 'secondary', 3, 'علم النفس والاجتماع'),
      ('al_azhar', 'secondary', 3, 'الاقتصاد'),
      ('al_azhar', 'secondary', 3, 'الإحصاء'),
      ('al_azhar', 'secondary', 3, 'اللغة الفرنسية'),

      -- ==================== AMERICAN DIPLOMA (الدبلومة الأمريكية — مسار موحّد) ====================
      ('american_diploma', 'secondary', 1, 'Math (EST / ACT / SAT)'),
      ('american_diploma', 'secondary', 1, 'English (EST / ACT / SAT)'),
      ('american_diploma', 'secondary', 1, 'Biology (EST / ACT)'),
      ('american_diploma', 'secondary', 1, 'Chemistry (EST / ACT)'),
      ('american_diploma', 'secondary', 1, 'Physics (EST / ACT)'),
      ('american_diploma', 'secondary', 1, 'اللغة العربية'),
      ('american_diploma', 'secondary', 1, 'التاريخ')
  ) AS mapping(sys, stg, grd, sname)
  JOIN "study_tracks" st
    ON st."system" = mapping.sys
   AND st."stage" = mapping.stg
   AND st."grade" = mapping.grd
   AND st."isActive" = true
  JOIN "subjects" s
    ON s."name" = mapping.sname
   AND s."isActive" = true
  ON CONFLICT ("trackId", "subjectId") DO NOTHING;
END $$;
